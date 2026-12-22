import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect, it } from "@effect/vitest";
import {
  LocalPipelineEngine,
  Execution,
  Fn,
  Inbox,
  Outbox,
  Pipeline,
  Query,
  Resource,
  View,
  Worker,
  WorkerHttp,
  eq,
} from "@tractorbeam/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlStorage from "../src/internal/sqlStorage.ts";
import { Storage, table, Transaction } from "../src/internal/storage.ts";

const Sql = SqliteClient.layer({ filename: ":memory:" });

const Protocol = WorkerHttp.layerProtocol({ url: "https://worker.example/rpc" }).pipe(
  Layer.provide(FetchHttpClient.layer),
);

const Requests = Inbox.make("Requests", {
  schema: Schema.Struct({ id: Schema.String, text: Schema.String }),
});

const a = { id: "a", text: "hello" };
const b = { id: "b", text: "hello" };

it.effect("a lost HTTP reply spends one attempt and the remote answer survives reopening", () =>
  Effect.gen(function* () {
    const attempts: Execution["Service"][] = [];

    const size = Fn.make("Size", {
      input: Schema.String,
      output: Schema.Int,
      retry: { maxAttempts: 2 },
      run: (text) =>
        Effect.gen(function* () {
          const execution = yield* Execution;
          attempts.push(execution);
          return text.length;
        }),
    });

    const sizes = View.make("Sizes", {
      query: Query.from(Requests).select((row) => ({ size: size.call(row.text) })),
    });

    const pipeline = Pipeline.make("Remote", {
      inboxes: [Requests],
      functions: [size],
      views: [sizes],
      outboxes: [],
    });

    const serve = yield* WorkerHttp.toWebHandler(pipeline);
    const Engine = LocalPipelineEngine.layerSql(pipeline, Protocol);

    let sent = 0;

    const insert = (row: typeof a) =>
      Effect.gen(function* () {
        const service = yield* pipeline;
        yield* service.evaluate(Requests.insert([row]), { id: row.id });
        const snapshot = yield* service.snapshot(sizes);
        return snapshot.rows;
      }).pipe(
        Effect.provide(Engine),
        Effect.provideService(FetchHttpClient.Fetch, (url, init) =>
          serve(new Request(url, init)).then((response) => {
            if (++sent === 1) {
              throw new Error("Lost reply");
            }

            return response;
          }),
        ),
      );

    const first = yield* insert(a);
    const reopened = yield* insert(b);
    expect(first).toEqual([{ size: 5 }]);
    expect(reopened).toEqual([{ size: 5 }, { size: 5 }]);
    expect(sent).toBe(2);
    expect(attempts.map((execution) => execution.attempts[0].attempt)).toEqual([1, 2]);
    expect(attempts[0]!.attempts[0].logicalCallId).toBe(attempts[1]!.attempts[0].logicalCallId);
    expect(attempts[0]!.physicalCallId).not.toBe(attempts[1]!.physicalCallId);
  }).pipe(Effect.provide(Sql)),
);

for (const reply of ["dropped body", "invalid JSON"]) {
  it.effect(
    `HTTP delivery retries a lost acknowledgement but rejects malformed replies: ${reply}`,
    () =>
      Effect.gen(function* () {
        const ids: string[] = [];

        const sink = Outbox.make("Sink", {
          query: Query.from(Requests).select((r) => r),
          retry: { maxAttempts: 2, initialDelay: 0 },
          to: ({ deliveryId }) =>
            Effect.sync(() => {
              ids.push(deliveryId);
            }),
        });

        const pipeline = Pipeline.make("Notify", {
          inboxes: [Requests],
          functions: [],
          outboxes: [sink],
        });

        const serve = yield* WorkerHttp.toWebHandler(pipeline);

        yield* Effect.gen(function* () {
          const service = yield* pipeline;
          const insert = service.evaluate(Requests.insert([a]), { id: "one" });

          if (reply === "invalid JSON") {
            const failure = yield* Effect.flip(insert);

            expect(failure).toMatchObject({
              cause: { _tag: "RpcClientError", reason: { _tag: "RpcClientDefect" } },
            });

            expect(ids).toHaveLength(1);
            return;
          }

          yield* insert;
          expect(ids).toHaveLength(2);
          expect(ids[1]).toBe(ids[0]);
        }).pipe(
          Effect.provide(LocalPipelineEngine.layerSql(pipeline, Protocol)),
          Effect.provideService(FetchHttpClient.Fetch, (url, init) =>
            serve(new Request(url, init)).then((response) => {
              if (ids.length !== 1) {
                return response;
              }

              if (reply === "invalid JSON") {
                return new Response("{", { headers: response.headers });
              }

              return new Response(
                new ReadableStream({
                  pull(controller) {
                    controller.error(new Error("Disconnected after headers"));
                  },
                }),
                { headers: response.headers },
              );
            }),
          ),
        );
      }).pipe(Effect.provide(Sql)),
  );
}

it.effect("HTTP timeouts exhaust the attempt budget and leave the outcome indeterminate", () =>
  Effect.gen(function* () {
    const first = yield* Deferred.make<void>();
    const second = yield* Deferred.make<void>();
    const attempts: number[] = [];

    const slow = Fn.make("Slow", {
      input: Schema.String,
      output: Schema.String,
      timeout: "1 second",
      retry: { maxAttempts: 2 },
      run: () =>
        Effect.gen(function* () {
          const execution = yield* Execution;
          attempts.push(execution.attempts[0].attempt);
          yield* Deferred.succeed(attempts.length === 1 ? first : second, undefined);
          return yield* Effect.never;
        }),
    });

    const results = View.make("Results", {
      query: Query.from(Requests).select((r) => ({ text: slow.call(r.text) })),
    });

    const pipeline = Pipeline.make("Timeout", {
      inboxes: [Requests],
      functions: [slow],
      views: [results],
      outboxes: [],
    });

    const serve = yield* WorkerHttp.toWebHandler(pipeline);

    yield* Effect.gen(function* () {
      const service = yield* pipeline;
      const evaluation = yield* service.evaluate(Requests.insert([a]), { id: "one", wait: false });
      yield* Deferred.await(first);
      yield* TestClock.adjust(1000);
      yield* Deferred.await(second);
      yield* TestClock.adjust(1000);
      yield* evaluation;
      const calls = yield* service.evaluate(Query.from(slow.logicalCalls).select((r) => r));
      expect(calls.map((call) => call.status)).toEqual([{ _tag: "Indeterminate" }]);
      expect(attempts).toEqual([1, 2]);
    }).pipe(
      Effect.provide(LocalPipelineEngine.layerSql(pipeline, Protocol)),
      Effect.provideService(FetchHttpClient.Fetch, (url, init) => serve(new Request(url, init))),
    );
  }).pipe(Effect.provide(Sql)),
);

const Events = Inbox.make("Events", {
  schema: Schema.Struct({
    id: Schema.String,
    at: Schema.Finite,
    value: Schema.String,
    deleted: Schema.Boolean,
  }),
});

const row = (at: number, value: string, id = "a") => ({
  id,
  at,
  value,
  deleted: value === "deleted",
});

const current = Query.from(Events)
  .latestBy(
    (r) => r.id,
    (r) => r.at,
  )
  .where((r) => eq(r.deleted, false));

it.effect("recovery removes one duplicate and reuses results regardless of determinism", () => {
  let decodes = 0;
  let analyses = 0;

  const Normalize = Fn.make("Normalize", {
    input: Events.schema,
    key: ["value"],
    output: Schema.String,
  });

  const normalize = Normalize.toLayer({
    deterministic: true,
    run: (input) =>
      Effect.sync(() => {
        decodes++;
        return input.value.toUpperCase();
      }),
  });

  const Analyze = Fn.make("Analyze", {
    input: Schema.String,
    output: Schema.String,
    run: (text) => Effect.sync(() => `${text}/${++analyses}`),
  });

  const normalized = View.make("Normalized", {
    query: current.select((r) => ({ text: Normalize.call(r) })),
  });

  const query = Query.from(normalized).select((r) => ({ analysis: Analyze.call(r.text) }));

  const Results = View.make("Results", { query });

  const pipeline = Pipeline.make("Recovery", {
    inboxes: [Events],
    functions: [Normalize, Analyze],
    views: [Results, normalized],
    outboxes: [],
  });

  const Engine = pipeline.layer.pipe(
    Layer.provide(LocalPipelineEngine.layerSql(Worker.make(normalize, Analyze))),
  );

  return Effect.gen(function* () {
    const start = yield* Effect.gen(function* () {
      const service = yield* pipeline;

      yield* service.evaluate(Events.insert([row(1, "hello"), row(1, "hello", "b")]), {
        id: "one",
      });

      return yield* service.snapshot(Results);
    }).pipe(Effect.provide(Engine));

    expect(start.rows).toEqual([{ analysis: "HELLO/1" }, { analysis: "HELLO/1" }]);
    expect(decodes).toBe(1);

    yield* Effect.gen(function* () {
      const service = yield* pipeline;
      const restored = yield* service.snapshot(Results);
      expect(restored).toEqual(start);

      const calls = yield* service.evaluate(
        Query.from(Normalize.logicalCalls).select((r) => ({ status: r.status })),
      );

      expect(calls).toEqual([{ status: { _tag: "Succeeded", value: "HELLO" } }]);
      yield* service.evaluate(Events.insert([row(2, "deleted")]), { id: "two" });

      const changes = yield* service
        .subscribe(Results, start.cursor)
        .pipe(Stream.take(1), Stream.runCollect);

      expect(changes[0]?.changes).toEqual([{ _tag: "Remove", row: { analysis: "HELLO/1" } }]);
      const invalid = yield* service.subscribe(Results, "bad").pipe(Stream.runDrain, Effect.flip);
      expect(invalid._tag).toBe("InvalidCursor");
    }).pipe(Effect.provide(Engine));

    expect(decodes).toBe(1);
    expect(analyses).toBe(1);
  }).pipe(Effect.provide(Sql));
});

for (const transport of ["local", "HTTP"]) {
  const quota = Resource.make("Quota");

  it.effect(
    `${transport}: reopening frees the interrupted call's slot but preserves the shared request window`,
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const executions: Execution["Service"][] = [];

        const analyze = Fn.make("Analyze", {
          input: Schema.String,
          output: Schema.String,
          resources: [quota],
          retry: { maxAttempts: 2 },
          run: Effect.fn("Analyze")(function* (text: string) {
            const execution = yield* Execution;
            executions.push(execution);

            if (executions.length === 1) {
              yield* Deferred.succeed(started, undefined);
              return yield* Effect.never;
            }

            return text;
          }),
        });

        const results = View.make("Results", {
          query: Query.from(Requests).select((r) => ({ text: analyze.call(r.text) })),
        });

        const deploy = (name: string) =>
          Pipeline.make(name, {
            inboxes: [Requests],
            functions: [analyze],
            views: [results],
            outboxes: [],
          });

        const pipeline = deploy("Interrupted");
        const other = deploy("Other");
        const serve = transport === "HTTP" ? yield* WorkerHttp.toWebHandler(pipeline) : undefined;
        let sent = 0;

        const engine = (target: typeof pipeline) =>
          serve
            ? LocalPipelineEngine.layerSql(target, Protocol).pipe(
                Layer.provide(
                  Layer.succeed(FetchHttpClient.Fetch, (url, init) => {
                    sent++;
                    return serve(new Request(url, init));
                  }),
                ),
              )
            : LocalPipelineEngine.layerSql(target);

        yield* Effect.gen(function* () {
          const service = yield* pipeline;

          yield* service
            .evaluate(Requests.insert([a]), { id: "one", wait: false })
            .pipe(Effect.asVoid);

          yield* Deferred.await(started);
        }).pipe(Effect.provide(engine(pipeline)));

        // The second pipeline can take the only slot and spend the remaining request.
        yield* TestClock.adjust(100);

        yield* Effect.gen(function* () {
          const service = yield* other;
          yield* service.evaluate(Requests.insert([b]), { id: "two" });
          expect(executions).toHaveLength(2);
        }).pipe(Effect.provide(engine(other)));

        yield* Effect.gen(function* () {
          const service = yield* pipeline;
          const done = yield* service.evaluate(Requests.insert([]), { id: "one", wait: false });
          yield* TestClock.adjust(899);
          const physical = Query.from(analyze.physicalCalls).select((r) => r);
          const first = executions[0]!;

          const history = yield* service.evaluate(physical);

          expect(history).toMatchObject([
            { physicalCallId: first.physicalCallId, status: "indeterminate" },
          ]);

          expect(executions).toHaveLength(2);

          yield* TestClock.adjust(1);
          yield* done;
          expect(executions).toHaveLength(3);
          const retry = executions[2]!;

          expect(retry.attempts[0]).toMatchObject({
            logicalCallId: first.attempts[0].logicalCallId,
            attempt: 2,
          });

          expect(retry.physicalCallId).not.toBe(first.physicalCallId);
          expect(sent).toBe(transport === "HTTP" ? 3 : 0);
        }).pipe(Effect.provide(engine(pipeline)));
      }).pipe(
        Effect.provide([
          Sql,
          quota.layer(Resource.maxConcurrency(1), Resource.maxRequests(2, 1000)),
        ]),
      ),
  );
}

for (const [transport, interrupted] of [
  ["local", "parent"],
  ["local", "child"],
  ["local", "rejected child"],
  ["HTTP", "parent"],
  ["HTTP", "child"],
  ["HTTP", "rejected child"],
] as const) {
  it.effect(
    `${transport}: reopening a nested call reuses its first result and backs off only the unfinished call: ${interrupted}`,
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        let reads = 0;
        const attempts: number[] = [];

        const first = Fn.make("First", {
          input: Schema.Struct({ text: Schema.String, trace: Schema.Int }),
          output: Schema.String,
          error: Schema.String,
          key: ["text"],
          run: ({ text }) => {
            const answer = `${text}/${++reads}`;
            return interrupted === "rejected child" ? Effect.fail(answer) : Effect.succeed(answer);
          },
        });

        const retry = { maxAttempts: 2, initialDelay: 1000 };

        const pause = Effect.fn("Pause")(function* (text: string) {
          const execution = yield* Execution;
          attempts.push(execution.attempts[0].attempt);

          if (attempts.length === 1) {
            yield* Deferred.succeed(started, undefined);
            return yield* Effect.never;
          }

          return text;
        });

        const last = Fn.make("Last", {
          input: Schema.String,
          output: Schema.String,
          retry,
          batch: { maxSize: 2, maxWait: 0 },
          run: Effect.fn("Last")(function* ([text]) {
            if (interrupted === "rejected child" && !attempts.length) {
              const execution = yield* Execution;
              attempts.push(execution.attempts[0].attempt);
              return [Result.succeed(text), Result.succeed(text)];
            }

            const value = yield* pause(text);
            return [Result.succeed(value)];
          }),
        });

        const parent = Fn.make("Parent", {
          input: Schema.String,
          output: Schema.String,
          retry,
          run: Effect.fn("Parent")(function* (text: string) {
            const answers = yield* Fn.all(
              [1, 2, 1].map((trace) => Effect.result(first({ text, trace }))),
            );

            const value = Result.getOrElse(answers[0]!, (error) => error);

            const answer =
              interrupted === "rejected child" ? Result.fail(value) : Result.succeed(value);

            expect(answers).toEqual([answer, answer, answer]);
            return yield* interrupted === "parent" ? pause(value) : last(value);
          }),
        });

        const results = View.make("Results", {
          query: Query.from(Requests).select((r) => ({ text: parent.call(r.text) })),
        });

        const pipeline = Pipeline.make("Nested", {
          inboxes: [Requests],
          views: [results],
          outboxes: [],
          functions: [first, last, parent],
        });

        const serve = transport === "HTTP" ? yield* WorkerHttp.toWebHandler(pipeline) : undefined;

        const Engine = serve
          ? LocalPipelineEngine.layerSql(pipeline, Protocol).pipe(
              Layer.provide(
                Layer.succeed(FetchHttpClient.Fetch, (url, init) => serve(new Request(url, init))),
              ),
            )
          : LocalPipelineEngine.layerSql(pipeline);

        const calls = Query.from(parent.logicalCalls).select((r) => ({
          id: r.logicalCallId,
          status: r.status,
        }));

        const dependencies = Query.from(parent.dependencies).select((edge) => edge);
        const physical = Query.from(parent.physicalCalls).select((p) => p);

        const { id, edges } = yield* Effect.gen(function* () {
          const service = yield* pipeline;

          const evaluation = yield* service.evaluate(Requests.insert([a]), {
            id: "one",
            wait: false,
          });

          if (interrupted === "rejected child") {
            const failure = yield* Effect.flip(evaluation);

            const queryFailure = yield* Effect.flip(
              service.evaluate(Query.from(results).select((r) => r)),
            );

            expect(failure).toMatchObject({ cause: { reason: "WrongResultCount" } });
            expect(queryFailure).toEqual(failure);
          } else {
            yield* Deferred.await(started);
          }

          const rows = yield* service.evaluate(calls);

          expect(rows[0]!.status).toEqual({
            _tag: interrupted === "parent" ? "Running" : "Suspended",
          });

          const edges = yield* service.evaluate(dependencies);
          expect(edges).toHaveLength(interrupted === "parent" ? 2 : 3);
          const shared = edges.filter((edge) => edge.functionId === first.id);
          expect(shared).toHaveLength(2);
          expect(shared[0]!.childLogicalCallId).toEqual(shared[1]!.childLogicalCallId);
          return { id: rows[0]!.id, edges };
        }).pipe(Effect.provide(Engine));

        yield* Effect.gen(function* () {
          const service = yield* pipeline;

          const evaluation = yield* service.evaluate(Requests.insert([]), {
            id: "one",
            wait: false,
          });

          yield* TestClock.adjust(999);
          expect(attempts).toEqual([1]);
          yield* TestClock.adjust(1);
          yield* evaluation;
          const snapshot = yield* service.snapshot(results);
          const rows = yield* service.evaluate(calls);
          expect(snapshot.rows).toEqual([{ text: "hello/1" }]);
          expect(rows).toEqual([{ id, status: { _tag: "Succeeded", value: "hello/1" } }]);
          expect(reads).toBe(1);
          expect(attempts).toEqual([1, 2]);

          const restored = yield* service.evaluate(dependencies);
          const physicalCalls = yield* service.evaluate(physical);
          expect(restored).toEqual(edges);
          expect(physicalCalls).toHaveLength(3);

          for (const edge of restored) {
            expect(edge.parentLogicalCallId).toBe(id);

            expect(
              physicalCalls.find((p) => p.physicalCallId === edge.physicalCallId),
            ).toMatchObject({
              status: "completed",
              calls: [{ logicalCallId: id, attempt: 1 }],
            });
          }
        }).pipe(Effect.provide(Engine));
      }).pipe(Effect.provide(Sql)),
  );
}

for (const maxAttempts of [1, 2]) {
  it.effect(`reopening a rejected batch respects its ${maxAttempts}-attempt budget`, () =>
    Effect.gen(function* () {
      const resumed = yield* Deferred.make<void>();
      const executions: Execution["Service"][] = [];

      const score = Fn.make("Score", {
        input: Schema.String,
        output: Schema.Int,
        batch: { maxSize: 2, maxWait: 0 },
        retry: { maxAttempts },
        run: (texts) =>
          Effect.gen(function* () {
            const execution = yield* Execution;
            executions.push(execution);

            if (executions.length === 1) {
              return [Result.succeed(99)];
            }

            yield* Deferred.succeed(resumed, undefined);
            return texts.map((text) => Result.succeed(text.length));
          }),
      });

      const query = Query.from(Requests).select((r) => ({ size: score.call(r.text) }));
      const scores = View.make("Scores", { query });

      const pipeline = Pipeline.make("RejectedBatch", {
        inboxes: [Requests],
        functions: [score],
        views: [scores],
        outboxes: [],
      });

      const Engine = LocalPipelineEngine.layerSql(pipeline);

      yield* Effect.gen(function* () {
        const service = yield* pipeline;

        const evaluation = yield* service.evaluate(Requests.insert([a, { ...b, text: "hi" }]), {
          id: "one",
          wait: false,
        });

        const failure = yield* Effect.flip(evaluation);
        expect(failure).toMatchObject({ cause: { reason: "WrongResultCount" } });

        expect(executions).toHaveLength(1);
      }).pipe(Effect.provide(Engine));

      yield* Effect.gen(function* () {
        const service = yield* pipeline;

        if (maxAttempts === 2) {
          yield* Deferred.await(resumed);
        }

        const rows = yield* service.evaluate(Query.from(scores).select((r) => r));
        expect(rows).toEqual(maxAttempts === 2 ? [{ size: 5 }, { size: 2 }] : []);
        expect(executions).toHaveLength(maxAttempts);

        if (maxAttempts === 2) {
          expect(executions[1]!.attempts).toEqual(
            executions[0]!.attempts.map((c) => ({ ...c, attempt: 2 })),
          );
        }
      }).pipe(Effect.provide(Engine));
    }).pipe(Effect.provide(Sql)),
  );

  it.effect(
    `reopening a running call respects its ${maxAttempts}-attempt budget without new input`,
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const resumed = yield* Deferred.make<void>();
        const executions: Execution["Service"][] = [];

        const analyze = Fn.make("Analyze", {
          input: Schema.String,
          output: Schema.String,
        });

        const results = View.make("Results", {
          query: Query.from(Requests).select((r) => ({ text: analyze.call(r.text) })),
        });

        const deploy = (budget: number) =>
          Pipeline.make("Resume", {
            inboxes: [Requests],
            views: [results],
            outboxes: [],
            functions: [
              analyze.toLayer({
                retry: { maxAttempts: budget },
                run: (text) =>
                  Effect.gen(function* () {
                    const execution = yield* Execution;
                    executions.push(execution);

                    if (executions.length === 1) {
                      yield* Deferred.succeed(started, undefined);
                      return yield* Effect.never;
                    }

                    yield* Deferred.succeed(resumed, undefined);
                    return text;
                  }),
              }),
            ],
          });

        const initial = deploy(maxAttempts === 1 ? 2 : 1);
        const pipeline = deploy(maxAttempts);
        const Engine = LocalPipelineEngine.layerSql(pipeline);

        yield* Effect.gen(function* () {
          const service = yield* initial;

          yield* service
            .evaluate(Requests.insert([a]), { id: "one", wait: false })
            .pipe(Effect.asVoid);

          yield* Deferred.await(started);
        }).pipe(Effect.provide(LocalPipelineEngine.layerSql(initial)));

        yield* Effect.gen(function* () {
          const service = yield* pipeline;

          if (maxAttempts === 2) {
            yield* Deferred.await(resumed);
          }

          const calls = yield* service.evaluate(Query.from(analyze.logicalCalls).select((r) => r));
          expect(calls).toHaveLength(1);

          if (maxAttempts === 1) {
            expect(calls[0]!.status).toEqual({ _tag: "Indeterminate" });
          } else {
            const rows = yield* service.evaluate(Query.from(results).select((r) => r));
            expect(rows).toEqual([{ text: a.text }]);
          }

          expect(executions.map((e) => e.attempts[0].attempt)).toEqual(
            [1, 2].slice(0, maxAttempts),
          );

          expect(new Set(executions.map((e) => e.attempts[0].logicalCallId)).size).toBe(1);
        }).pipe(Effect.provide(Engine));
      }).pipe(Effect.provide(Sql)),
  );
}

it.effect("one resumed worker batch preserves each input's downstream delivery boundary", () => {
  const started = Deferred.makeUnsafe<void>();
  const writing = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  const batches: (readonly string[])[] = [];
  const written: string[] = [];

  const classify = Fn.make("Classify", {
    input: Schema.String,
    output: Schema.String,
    retry: { maxAttempts: 2 },
    batch: { maxSize: 2, maxWait: 0 },
    run: (ids) =>
      Effect.gen(function* () {
        batches.push(ids);

        if (batches.length <= 2) {
          if (batches.length === 2) {
            yield* Deferred.succeed(started, undefined);
          }

          return yield* Effect.never;
        }

        return ids.map((id) => Result.succeed(id));
      }),
  });

  const sink = Outbox.make("Sink", {
    query: Query.from(Requests).select((r) => ({ id: classify.call(r.id) })),
    to: ({ changes }) =>
      Effect.gen(function* () {
        for (const { row } of changes) {
          if (row.id === b.id) {
            yield* Deferred.succeed(writing, undefined);
            yield* Deferred.await(release);
          }

          written.push(row.id);
        }
      }),
  });

  const pipeline = Pipeline.make("Mixed", {
    inboxes: [Requests],
    functions: [classify],
    outboxes: [sink],
  });

  const Engine = LocalPipelineEngine.layerSql(pipeline);
  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.evaluate(Requests.insert([a]), { id: "one", wait: false }).pipe(Effect.asVoid);
      yield* service.evaluate(Requests.insert([b]), { id: "two", wait: false }).pipe(Effect.asVoid);
      yield* Deferred.await(started);
    }).pipe(Effect.provide(Engine));

    yield* Effect.gen(function* () {
      const service = yield* pipeline;
      const first = yield* service.evaluate(Requests.insert([]), { id: "one", wait: false });
      const second = yield* service.evaluate(Requests.insert([]), { id: "two", wait: false });
      const waiting = yield* Effect.forkChild(second);
      yield* Deferred.await(writing);
      yield* first;
      expect(batches[2]).toEqual([a.id, b.id]);
      expect(written).toEqual([a.id]);
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(release, undefined);
      yield* second;
      expect(written).toEqual([a.id, b.id]);
    }).pipe(Effect.provide(Engine));
  }).pipe(Effect.provide(Sql));
});

it.effect("an interrupted final write is indeterminate and cannot spend another attempt", () => {
  const started = Deferred.makeUnsafe<void>();
  let writes = 0;

  const sink = Outbox.make("Sink", {
    query: Query.from(Requests).select((r) => r),
    retry: { maxAttempts: 1 },
    to: () =>
      Effect.gen(function* () {
        writes++;
        yield* Deferred.succeed(started, undefined);
        return yield* Effect.never;
      }),
  });

  const failed = View.make("Failed", {
    query: Query.from(sink.deliveries)
      .where((d) => eq(d.status._tag, "Failed"))
      .select((d) => ({ id: d.deliveryId, error: d.status.error })),
  });

  const pipeline = Pipeline.make("Interrupted", {
    inboxes: [Requests],
    functions: [],
    outboxes: [sink],
    views: [failed],
  });

  const Engine = LocalPipelineEngine.layerSql(pipeline);

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.evaluate(Requests.insert([a]), { id: "one", wait: false }).pipe(Effect.asVoid);
      yield* Deferred.await(started);
    }).pipe(Effect.provide(Engine));

    yield* Effect.gen(function* () {
      const service = yield* pipeline;
      const first = yield* service.evaluate(Requests.insert([]), { id: "one", wait: false });
      const failure = yield* Effect.flip(first);
      const calls = yield* service.evaluate(Query.from(sink.physicalCalls).select((r) => r));
      const snapshot = yield* service.snapshot(failed);
      expect(writes).toBe(1);
      expect(calls).toMatchObject([{ status: "indeterminate" }]);
      const id = calls[0]!.calls[0].logicalCallId;
      expect(snapshot.rows).toEqual([{ id, error: "No acknowledgement before restart" }]);
      expect(failure.cause).toMatchObject({ deliveryId: id, attempts: 1 });
    }).pipe(Effect.provide(Engine));
  }).pipe(Effect.provide(Sql));
});

it.effect("a retry survives restart ahead of later deliveries and retains its history", () => {
  const started = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  const ids: string[] = [];
  const executions: Execution["Service"][] = [];

  const Send = Outbox.make("Send", {
    query: Query.from(Requests).select((r) => ({ id: r.id })),
    retry: { maxAttempts: 2, initialDelay: "1 second" },
    to: (batch) =>
      Effect.gen(function* () {
        ids.push(batch.deliveryId);
        const execution = yield* Execution;
        executions.push(execution);

        if (ids.length === 1) {
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
          return yield* Effect.fail("lost acknowledgement");
        }
      }),
  });

  const pipeline = Pipeline.make("Notify", {
    inboxes: [Requests],
    functions: [],
    outboxes: [Send],
  });

  const Engine = LocalPipelineEngine.layerSql(pipeline);
  const deliveries = Query.from(Send.deliveries).select((r) => r);
  const physical = Query.from(Send.physicalCalls).select((r) => r);

  const interrupt = Effect.gen(function* () {
    const engine = yield* pipeline;

    const unreadable = yield* Effect.flip(
      engine.snapshot(View.make("Send", { query: Send.query })),
    );

    expect(unreadable._tag).toBe("EngineError");
    const first = yield* engine.evaluate(Requests.insert([a]), { id: "one", wait: false });
    const waiting = yield* Effect.forkChild(first);
    yield* Deferred.await(started);
    const running = yield* engine.evaluate(deliveries);

    expect(running).toEqual([
      {
        deliveryId: ids[0],
        changes: [{ _tag: "Insert", row: { id: a.id } }],
        attempt: 1,
        status: { _tag: "Running" },
      },
    ]);

    const second = yield* engine.evaluate(Requests.insert([b]), { id: "two", wait: false });
    yield* Deferred.succeed(release, undefined);

    const pending = yield* engine.evaluate(deliveries).pipe(
      Effect.repeat({
        times: 100,
        until: (rows) => rows.some((r) => r.status._tag === "Retrying"),
      }),
    );

    expect(pending.find((r) => r.deliveryId === ids[0])?.status).toEqual({
      _tag: "Retrying",
      error: "lost acknowledgement",
    });

    expect(waiting.pollUnsafe()).toBeUndefined();
    expect(ids).toHaveLength(1);
    const queued = pending.find((r) => r.status._tag === "Queued")!;
    expect(queued.changes).toEqual([{ _tag: "Insert", row: { id: b.id } }]);
    return { first: first.id, second: second.id, queued: queued.deliveryId };
  }).pipe(Effect.provide(Engine));

  return Effect.gen(function* () {
    const accepted = yield* interrupt;

    const resume = Effect.gen(function* () {
      const engine = yield* pipeline;
      const first = yield* engine.evaluate(Requests.insert([]), { id: "one", wait: false });
      const second = yield* engine.evaluate(Requests.insert([]), { id: "two", wait: false });
      expect([first.id, second.id]).toEqual([accepted.first, accepted.second]);
      yield* TestClock.adjust("1 second");
      yield* first;
      yield* second;
      expect(ids).toEqual([ids[0], ids[0], accepted.queued]);
      const rows = yield* engine.evaluate(deliveries);
      expect(rows).toHaveLength(2);

      for (const [deliveryId, id, attempt] of [
        [ids[0], a.id, 2],
        [accepted.queued, b.id, 1],
      ] as const) {
        expect(rows).toContainEqual({
          deliveryId,
          changes: [{ _tag: "Insert", row: { id } }],
          attempt,
          status: { _tag: "Succeeded" },
        });
      }

      const calls = yield* engine.evaluate(physical);
      expect(calls).toHaveLength(3);
      expect(new Set(executions.map((e) => e.physicalCallId)).size).toBe(3);

      for (const [i, execution] of executions.entries()) {
        const attempt = { logicalCallId: ids[i], attempt: i === 1 ? 2 : 1 };
        expect(execution.attempts).toMatchObject([attempt]);
        const call = calls.find((c) => c.physicalCallId === execution.physicalCallId)!;
        expect(call).toMatchObject({ status: "completed", calls: [attempt] });

        expect(call.calls[0].result).toEqual(
          Option.some(i === 0 ? Result.fail("lost acknowledgement") : Result.succeed(undefined)),
        );
      }
    }).pipe(Effect.provide(Engine));

    yield* resume;
    yield* resume;
  }).pipe(Effect.provide(Sql));
});

it.effect("transaction queries see staged inserts and rollback discards every write", () =>
  Effect.gen(function* () {
    const db = yield* Storage;
    const rows = table("jobs", Requests.schema);

    const aborted = yield* db
      .commit(
        Effect.gen(function* () {
          yield* rows.insert(a);
          yield* rows.insert(b);

          const tx = yield* Transaction;

          const found = yield* tx.collect(
            Query.from(rows)
              .where((r) => eq(r.id, "b"))
              .select((r) => ({ id: r.id })),
            [rows],
          );

          expect(found).toEqual([{ id: "b" }]);
          return yield* Effect.fail("abort");
        }),
      )
      .pipe(Effect.flip);

    expect(aborted).toBe("abort");
    const state = yield* db.snapshot(rows);
    expect(state.rows).toEqual([]);
  }).pipe(Effect.provide(SqlStorage.layer.pipe(Layer.provide(Sql)))),
);

it.effect(
  "storage reports a commit whose reply was lost and refuses writes when it can't tell",
  () => {
    const rows = table("jobs", Requests.schema);
    let fault: "none" | "lost reply" | "disconnect" = "none";
    let offline = false;

    const lost = Effect.fail(
      SqlError.SqlError.make({
        reason: SqlError.ConnectionError.make({ cause: undefined, message: "Connection lost" }),
      }),
    );

    const Flaky = Layer.effect(
      SqlClient.SqlClient,
      Effect.map(
        SqlClient.SqlClient,
        (sql) =>
          new Proxy(sql, {
            apply: (target, self, args) =>
              offline ? lost : Reflect.apply(target as never, self, args),
            get: (target, key, receiver) =>
              key === "withTransaction"
                ? <A, E, R>(body: Effect.Effect<A, E, R>) =>
                    target.withTransaction(body).pipe(
                      Effect.tap(() =>
                        Effect.suspend(() => {
                          offline = fault === "disconnect";
                          return fault === "none" ? Effect.void : lost;
                        }),
                      ),
                    )
                : Reflect.get(target, key, receiver),
          }),
      ),
    ).pipe(Layer.provide(Sql));

    return Effect.gen(function* () {
      const db = yield* Storage;
      fault = "lost reply";
      yield* db.commit(rows.insert(a));
      const landed = yield* db.snapshot(rows);
      expect(landed.rows).toEqual([a]);

      fault = "disconnect";
      yield* Effect.flip(db.commit(rows.insert(b)));
      fault = "none";
      offline = false;
      yield* Effect.flip(db.commit(Effect.flatMap(Transaction, (tx) => tx.replace(rows, [a]))));
      const kept = yield* db.snapshot(rows);
      expect(kept.rows).toEqual([a, b]);
    }).pipe(Effect.provide(SqlStorage.layer.pipe(Layer.provide(Flaky))));
  },
);
