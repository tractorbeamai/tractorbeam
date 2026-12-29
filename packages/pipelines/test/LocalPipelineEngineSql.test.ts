import { DatabaseSync } from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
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
} from "@tractorbeam/pipelines";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Rec from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Storage from "../src/internal/storage/storage.ts";
import { Sql, table } from "./sqlite.ts";

const Protocol = WorkerHttp.layerProtocol({ url: "https://worker.example/rpc" }).pipe(
  Layer.provide(FetchHttpClient.layer),
);

const Requests = Inbox.make("Requests", {
  schema: Schema.Struct({ id: Schema.String, text: Schema.String }),
  key: (row) => row.id,
});

const a = { id: "a", text: "hello" };
const b = { id: "b", text: "hello" };

it.effect("a lost HTTP reply spends one attempt and the remote answer survives reopening", () =>
  Effect.gen(function* () {
    const executions: Execution["Service"][] = [];

    const size = Fn.make("Size", {
      input: Schema.String,
      output: Schema.Int,
      retry: { maxAttempts: 2 },
      run: (text) =>
        Effect.gen(function* () {
          const execution = yield* Execution;
          executions.push(execution);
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
        yield* service.evaluate(Requests.insert([row]));
        const snapshot = yield* service.snapshot(sizes);
        return snapshot;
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
    expect(executions.map((execution) => execution.members[0].attempt)).toEqual([1, 2]);
    expect(executions[0]!.members[0].logicalCallId).toBe(executions[1]!.members[0].logicalCallId);
    expect(executions[0]!.physicalCallId).not.toBe(executions[1]!.physicalCallId);
  }).pipe(Effect.provide(Sql)),
);

for (const [reply, status] of [
  ["dropped body", "Succeeded"],
  [502, "Succeeded"],
  [503, "Succeeded"],
  [504, "Succeeded"],
  [520, "Succeeded"],
  [524, "Succeeded"],
  [401, "Stopped"],
  [500, "Stopped"],
  [525, "Stopped"],
  ["invalid JSON", "Stopped"],
] as const) {
  it.effect(
    `HTTP delivery retries a lost acknowledgement but stops on any other bad reply: ${reply}`,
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
          yield* service.evaluate(Requests.insert([a]));

          yield* service
            .evaluate(Query.from(sink.deliveries).select((d) => ({ tag: d.status._tag })))
            .pipe(Effect.repeat({ until: ([d]) => d?.tag === status }));

          if (status === "Stopped") {
            expect(ids).toHaveLength(1);
            return;
          }

          expect(ids).toHaveLength(2);
          expect(ids[1]).toBe(ids[0]);
        }).pipe(
          Effect.provide(LocalPipelineEngine.layerSql(pipeline, Protocol)),
          Effect.provideService(FetchHttpClient.Fetch, (url, init) =>
            serve(new Request(url, init)).then((response) => {
              if (ids.length !== 1) {
                return response;
              }

              if (typeof reply === "number") {
                return new Response("<html>Gateway error</html>", { status: reply });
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
          attempts.push(execution.members[0].attempt);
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
      const evaluation = yield* service.evaluate(Requests.insert([a]), { wait: false });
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

it.effect("a lost call ends every caller above it without running them again", () => {
  const started = Deferred.makeUnsafe<void>();
  const text = { input: Schema.String, output: Schema.String };

  const leaf = Fn.make("Leaf", {
    ...text,
    timeout: "1 second",
    run: () => Effect.andThen(Deferred.succeed(started, undefined), Effect.never),
  });

  const middle = Fn.make("Middle", { ...text, run: (value) => leaf(value) });
  const top = Fn.make("Top", { ...text, run: (value) => middle(value) });

  const results = View.make("Results", {
    query: Query.from(Requests).select((r) => ({ text: top.call(r.text) })),
  });

  const pipeline = Pipeline.make("Lost", {
    inboxes: [Requests],
    functions: [leaf, middle, top],
    views: [results],
  });

  return Effect.gen(function* () {
    const service = yield* pipeline;
    const insert = yield* service.evaluate(Requests.insert([a]), { wait: false });
    yield* Deferred.await(started);
    yield* TestClock.adjust("1 second");
    yield* insert;

    for (const fn of [leaf, middle, top]) {
      const calls = yield* service.evaluate(Query.from(fn.logicalCalls).select((r) => r));
      expect(calls.map((call) => call.status)).toEqual([{ _tag: "Indeterminate" }]);
      const runs = yield* service.evaluate(Query.from(fn.physicalCalls).select((r) => r));
      expect(runs).toHaveLength(1);
    }
  }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));
});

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
  .distinctOn(
    (r) => r.id,
    (r) => [Query.desc(r.at)],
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

      yield* service.evaluate(Events.insert([row(1, "hello"), row(1, "hello", "b")]));

      return yield* service.snapshot(Results);
    }).pipe(Effect.provide(Engine));

    expect(start).toEqual([{ analysis: "HELLO/1" }, { analysis: "HELLO/1" }]);
    expect(decodes).toBe(1);

    yield* Effect.gen(function* () {
      const service = yield* pipeline;
      const restored = yield* service.snapshot(Results);
      expect(restored).toEqual(start);

      const calls = yield* service.evaluate(
        Query.from(Normalize.logicalCalls).select((r) => ({ status: r.status })),
      );

      expect(calls).toEqual([{ status: { _tag: "Succeeded", value: "HELLO" } }]);
      const updates = yield* Queue.unbounded<unknown>();

      yield* service.subscribe(Results).pipe(
        Stream.runForEach((changes) => Queue.offer(updates, changes)),
        Effect.forkChild,
      );

      const analysis = { analysis: "HELLO/1" };
      const first = yield* Queue.take(updates);
      expect(first).toEqual([analysis, analysis].map((row) => ({ _tag: "Insert", row })));
      yield* service.evaluate(Events.insert([row(2, "deleted")]));
      const next = yield* Queue.take(updates);
      expect(next).toEqual([{ _tag: "Remove", row: analysis }]);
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
            resources: [quota],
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

          yield* service.evaluate(Requests.insert([a]), { wait: false }).pipe(Effect.asVoid);

          yield* Deferred.await(started);
        }).pipe(Effect.provide(engine(pipeline)));

        // The second pipeline can take the only slot and spend the remaining request.
        yield* TestClock.adjust(100);

        yield* Effect.gen(function* () {
          const service = yield* other;
          yield* service.evaluate(Requests.insert([b]));
          expect(executions).toHaveLength(2);
        }).pipe(Effect.provide(engine(other)));

        yield* Effect.gen(function* () {
          const service = yield* pipeline;
          const done = yield* service.evaluate(Requests.insert([a]), { wait: false });
          yield* TestClock.adjust(899);
          const physical = Query.from(analyze.physicalCalls).select((r) => r);
          const first = executions[0]!;

          const history = yield* service.evaluate(physical);

          expect(history).toMatchObject([
            { physicalCallId: first.physicalCallId, status: { _tag: "Indeterminate" } },
          ]);

          expect(executions).toHaveLength(2);

          yield* TestClock.adjust(1);
          yield* done;
          expect(executions).toHaveLength(3);
          const retry = executions[2]!;

          expect(retry.members[0]).toMatchObject({
            logicalCallId: first.members[0].logicalCallId,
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
          attempts.push(execution.members[0].attempt);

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
              attempts.push(execution.members[0].attempt);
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
            wait: false,
          });

          if (interrupted === "rejected child") {
            const failure = yield* Effect.flip(evaluation);

            const queryFailure = yield* Effect.flip(
              service.evaluate(Query.from(results).select((r) => r)),
            );

            expect(failure).toMatchObject({
              reason: { _tag: "Stopped", reason: expect.stringContaining("WrongResultCount") },
            });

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

          const evaluation = yield* service.evaluate(Requests.insert([a]), {
            wait: false,
          });

          yield* TestClock.adjust(999);
          expect(attempts).toEqual([1]);
          yield* TestClock.adjust(1);
          yield* evaluation;
          const snapshot = yield* service.snapshot(results);
          const rows = yield* service.evaluate(calls);
          expect(snapshot).toEqual([{ text: "hello/1" }]);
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
              status: { _tag: "Completed" },
              members: [{ logicalCallId: id, attempt: 1 }],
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
          wait: false,
        });

        const failure = yield* Effect.flip(evaluation);

        expect(failure).toMatchObject({
          reason: { _tag: "Stopped", reason: expect.stringContaining("WrongResultCount") },
        });

        const history = yield* service.evaluate(
          Query.from(score.logicalCalls).select((c) => ({ status: c.status._tag })),
        );

        expect(history).toEqual([{ status: "Stopped" }, { status: "Stopped" }]);
        const queryFailure = yield* Effect.flip(service.evaluate(query));
        expect(queryFailure).toEqual(failure);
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
          expect(executions[1]!.members).toEqual(
            executions[0]!.members.map((c) => ({ ...c, attempt: 2 })),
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

        const analyzeWith = (budget: number) =>
          Fn.make("Analyze", {
            input: Schema.String,
            output: Schema.String,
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
          });

        const analyze = analyzeWith(maxAttempts);

        const results = View.make("Results", {
          query: Query.from(Requests).select((r) => ({ text: analyze.call(r.text) })),
        });

        const deploy = (budget: number) =>
          Pipeline.make("Resume", {
            inboxes: [Requests],
            views: [results],
            outboxes: [],
            functions: [budget === maxAttempts ? analyze : analyzeWith(budget)],
          });

        const initial = deploy(maxAttempts === 1 ? 2 : 1);
        const pipeline = deploy(maxAttempts);
        const Engine = LocalPipelineEngine.layerSql(pipeline);

        yield* Effect.gen(function* () {
          const service = yield* initial;

          yield* service.evaluate(Requests.insert([a]), { wait: false }).pipe(Effect.asVoid);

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

          expect(executions.map((e) => e.members[0].attempt)).toEqual([1, 2].slice(0, maxAttempts));

          expect(new Set(executions.map((e) => e.members[0].logicalCallId)).size).toBe(1);
        }).pipe(Effect.provide(Engine));
      }).pipe(Effect.provide(Sql)),
  );
}

it.effect(
  "inserts answered by one resumed worker batch both wait for everything it unlocks",
  () => {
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

    const write = Fn.make("Write", {
      input: Schema.String,
      output: Schema.String,
      run: (id) =>
        Effect.gen(function* () {
          if (id === b.id) {
            yield* Deferred.succeed(writing, undefined);
            yield* Deferred.await(release);
          }

          written.push(id);
          return id;
        }),
    });

    const Written = View.make("Written", {
      query: Query.from(Requests).select((r) => ({ id: write.call(classify.call(r.id)) })),
    });

    const pipeline = Pipeline.make("Mixed", {
      inboxes: [Requests],
      functions: [classify, write],
      views: [Written],
      outboxes: [],
    });

    const Engine = LocalPipelineEngine.layerSql(pipeline);
    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const service = yield* pipeline;

        yield* service.evaluate(Requests.insert([a]), { wait: false }).pipe(Effect.asVoid);

        yield* service.evaluate(Requests.insert([b]), { wait: false }).pipe(Effect.asVoid);

        yield* Deferred.await(started);
      }).pipe(Effect.provide(Engine));

      yield* Effect.gen(function* () {
        const service = yield* pipeline;
        const first = yield* service.evaluate(Requests.insert([a]), { wait: false });
        const second = yield* service.evaluate(Requests.insert([b]), { wait: false });

        const waits = yield* Effect.forEach([first, second], (wait) => Effect.forkChild(wait), {
          concurrency: 1,
        });

        yield* Deferred.await(writing);
        yield* Effect.yieldNow;
        expect(batches[2]).toEqual([a.id, b.id]);
        expect(waits.map((wait) => wait.pollUnsafe())).toEqual([undefined, undefined]);
        yield* Deferred.succeed(release, undefined);
        yield* Effect.forEach(waits, Fiber.join, { concurrency: 1 });

        expect(written.toSorted()).toEqual([a.id, b.id].toSorted());
      }).pipe(Effect.provide(Engine));
    }).pipe(Effect.provide(Sql));
  },
);

it.effect("a view added on reopening calls its function for rows stored before it", () => {
  const measure = Fn.make("Measure", {
    input: Schema.String,
    output: Schema.Int,
    run: (text) => Effect.succeed(text.length),
  });

  const sizes = View.make("Sizes", {
    query: Query.from(Requests).select((row) => ({ id: row.id, size: measure.call(row.text) })),
  });

  const before = Pipeline.make("Added", { inboxes: [Requests], functions: [measure] });

  const after = Pipeline.make("Added", {
    inboxes: [Requests],
    functions: [measure],
    views: [sizes],
  });

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const service = yield* before;
      yield* service.evaluate(Requests.insert([a]));
    }).pipe(Effect.provide(LocalPipelineEngine.layerSql(before)));

    yield* Effect.gen(function* () {
      const service = yield* after;
      yield* service.evaluate(Requests.insert([{ id: "b", text: "goodbye" }]));
      const rows = yield* service.snapshot(sizes);

      expect(rows).toEqual([
        { id: "a", size: 5 },
        { id: "b", size: 7 },
      ]);
    }).pipe(Effect.provide(LocalPipelineEngine.layerSql(after)));
  }).pipe(Effect.provide(Layer.fresh(Sql)));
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

  const unknown = View.make("Unknown", {
    query: Query.from(sink.deliveries)
      .where((d) => eq(d.status._tag, "Indeterminate"))
      .select((d) => ({ id: d.deliveryId })),
  });

  const pipeline = Pipeline.make("Interrupted", {
    inboxes: [Requests],
    functions: [],
    outboxes: [sink],
    views: [unknown],
  });

  const Engine = LocalPipelineEngine.layerSql(pipeline);

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.evaluate(Requests.insert([a]), { wait: false }).pipe(Effect.asVoid);
      yield* Deferred.await(started);
    }).pipe(Effect.provide(Engine));

    yield* Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.evaluate(Requests.insert([a]));
      const calls = yield* service.evaluate(Query.from(sink.physicalCalls).select((r) => r));
      const snapshot = yield* service.snapshot(unknown);
      expect(writes).toBe(1);
      expect(calls).toMatchObject([{ status: { _tag: "Indeterminate" } }]);
      const id = calls[0]!.members[0].logicalCallId;
      expect(snapshot).toEqual([{ id }]);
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
    const first = yield* engine.evaluate(Requests.insert([a]), { wait: false });
    yield* Deferred.await(started);
    // The write hasn't finished, but its changes are in the outbox.
    yield* first;
    const running = yield* engine.evaluate(deliveries);

    expect(running).toEqual([
      {
        deliveryId: ids[0],
        changes: [{ _tag: "Insert", row: { id: a.id } }],
        attempt: 1,
        status: { _tag: "Running" },
      },
    ]);

    const second = yield* engine.evaluate(Requests.insert([b]), { wait: false });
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

    expect(ids).toHaveLength(1);
    const queued = pending.find((r) => r.status._tag === "Queued")!;
    expect(queued.changes).toEqual([{ _tag: "Insert", row: { id: b.id } }]);
    return { first: first.id, second: second.id, queued: queued.deliveryId };
  }).pipe(Effect.provide(Engine));

  return Effect.gen(function* () {
    const accepted = yield* interrupt;

    const resume = Effect.gen(function* () {
      const engine = yield* pipeline;
      const first = yield* engine.evaluate(Requests.insert([a]), { wait: false });
      const second = yield* engine.evaluate(Requests.insert([b]), { wait: false });
      expect([first.id, second.id]).toEqual([accepted.first, accepted.second]);
      yield* TestClock.adjust("1 second");
      yield* first;
      yield* second;

      const rows = yield* engine
        .evaluate(deliveries)
        .pipe(Effect.repeat({ until: (rows) => rows.every((r) => r.status._tag === "Succeeded") }));

      expect(ids).toEqual([ids[0], ids[0], accepted.queued]);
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
        expect(execution.members).toMatchObject([attempt]);
        const call = calls.find((c) => c.physicalCallId === execution.physicalCallId)!;
        expect(call).toMatchObject({ status: { _tag: "Completed" }, members: [attempt] });

        expect(call.members[0].result).toEqual(
          Option.some(i === 0 ? Result.fail("lost acknowledgement") : Result.succeed(undefined)),
        );
      }
    }).pipe(Effect.provide(Engine));

    yield* resume;
    yield* resume;
  }).pipe(Effect.provide(Sql));
});

it.effect(
  "storage reports a commit whose reply was lost and refuses writes when it can't tell",
  () => {
    const rows = table("jobs", Requests.schema);
    const all = Query.from(rows).select((row) => row);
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
      const { defineTable, listRows, createRows, transaction } = yield* Storage.Storage;
      const add = (row: typeof a) => transaction(createRows(rows, [row]));
      yield* defineTable(rows);
      fault = "lost reply";
      yield* add(a);
      const landed = yield* listRows(all);
      expect(landed).toEqual([a]);

      fault = "disconnect";
      yield* Effect.flip(add(b));
      fault = "none";
      offline = false;
      yield* Effect.flip(add({ ...a, id: "c" }));
      const kept = yield* listRows(all);
      expect(new Set(kept)).toEqual(new Set([a, b]));
    }).pipe(Effect.provide(Storage.layer.pipe(Layer.provide(Flaky))));
  },
);

it.effect("runs a program that owns its storage and providers", () => {
  const opened: string[] = [];

  class Tenant extends Context.Service<Tenant, string>()(
    "@tractorbeam/pipelines/test/LocalPipelineEngineSql.test/Tenant",
  ) {}

  const Rows = Inbox.make("Rows", { schema: Schema.Struct({ id: Schema.Int }) });

  // Reads its own database, which has a table the engine's doesn't.
  const Lookup = Fn.make("Lookup", {
    input: Schema.Int,
    output: Schema.String,
    run: (id) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const [row] = yield* sql<{ name: string }>`SELECT name FROM customers WHERE id = ${id}`;
        return `${yield* Tenant}/${row!.name}`;
      }).pipe(Effect.orDie),
  });

  const Customers = Pipeline.make("Customers", {
    inboxes: [Rows],
    functions: [Lookup],
    outboxes: [],
  });

  const track = (name: string) =>
    Layer.effectDiscard(
      Effect.acquireRelease(
        Effect.sync(() => opened.push(`open ${name}`)),
        () => Effect.sync(() => opened.push(`close ${name}`)),
      ),
    );

  const Source = Layer.effectDiscard(
    SqlClient.SqlClient.use((sql) =>
      sql`CREATE TABLE customers AS SELECT 1 AS id, 'Ada' AS name`.pipe(Effect.orDie),
    ),
  ).pipe(Layer.provideMerge(Sql));

  const program = LocalPipelineEngine.run(
    Customers,
    {
      storage: Layer.merge(Sql, track("storage")),
      providers: Layer.mergeAll(Source, Layer.succeed(Tenant, "acme"), track("providers")),
    },
    Effect.gen(function* () {
      const customers = yield* Customers;
      yield* customers.evaluate(Rows.insert([{ id: 1 }]));

      const rows = yield* customers.evaluate(
        Query.from(Rows).select((r) => ({ name: Lookup.call(r.id) })),
      );

      return { tenant: yield* Tenant, rows };
    }),
  );

  return Effect.gen(function* () {
    expect(opened).toEqual([]);

    // Each run starts from its own storage and closes everything it opened.
    for (let runs = 1; runs <= 2; runs++) {
      const result = yield* program;
      expect(result).toEqual({ tenant: "acme", rows: [{ name: "acme/Ada" }] });
      expect(opened.filter((event) => event.startsWith("open"))).toHaveLength(runs * 2);
      expect(opened.filter((event) => event.startsWith("close"))).toHaveLength(runs * 2);
    }
  });
});

// Deliveries are the only record of what a destination holds. A row that reads back
// differently from how it was delivered would go out again on every commit.
it.effect("an outbox delivers a row once, however hard its values are to store", () => {
  const Values = Inbox.make("Values", {
    schema: Schema.Struct({
      id: Schema.String,
      n: Schema.Finite,
      note: Schema.NullOr(Schema.String),
      big: Schema.BigInt,
      bytes: Schema.Uint8Array,
      nested: Schema.Struct({ "a.b": Schema.optionalKey(Schema.String), at: Schema.DateTimeUtc }),
    }),
  });

  const Copy = Outbox.make("Copy", {
    query: Query.from(Values).select((r) => ({ ...r, third: Query.div(r.n, 3) })),
    to: () => Effect.void,
  });

  const pipeline = Pipeline.make("Values", { inboxes: [Values], outboxes: [Copy] });

  const value = {
    id: "\ud800",
    n: 5e-324,
    note: null,
    big: 2n ** 80n,
    bytes: new Uint8Array([0, 255]),
    nested: { at: DateTime.makeUnsafe(5) },
  };

  const other = {
    ...value,
    id: "b",
    n: 0.1,
    nested: { "a.b": "\udfff\0", at: DateTime.makeUnsafe(6) },
  };

  return Effect.gen(function* () {
    const service = yield* pipeline;
    yield* service.evaluate(Values.insert([value, value, other]));
    yield* service.evaluate(Values.insert([{ ...value, id: "c" }]));

    const deliveries = yield* service.evaluate(
      Query.from(Copy.deliveries).select((r) => ({ changes: r.changes })),
    );

    const ids = deliveries.map(({ changes }) => changes.map(({ _tag, row }) => [_tag, row.id]));

    expect(new Set(ids.map((group) => group.toSorted()))).toEqual(
      new Set([
        [
          ["Insert", "b"],
          ["Insert", "\ud800"],
          ["Insert", "\ud800"],
        ],
        [["Insert", "c"]],
      ]),
    );
  }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));
});

it.effect(
  "a changed outbox query delivers the difference, or starts afresh with new columns",
  () => {
    const Items = Inbox.make("Items", {
      schema: Schema.Struct({ id: Schema.Int, kind: Schema.String }),
    });

    const received: (readonly Query.Change<unknown>[])[] = [];

    // Reopens the pipeline with this query, inserts one item and waits for its delivery.
    const reopen = <F extends Query.Fields>(query: Query.Query<F>, id: number) => {
      const Copy = Outbox.make("Copy", {
        query,
        to: ({ changes }) => Effect.sync(() => received.push(changes)),
      });

      const pipeline = Pipeline.make("Items", { inboxes: [Items], outboxes: [Copy] });

      return Effect.gen(function* () {
        const service = yield* pipeline;
        const sent = received.length;
        yield* service.evaluate(Items.insert([{ id, kind: "k" }]));
        yield* Effect.yieldNow.pipe(Effect.repeat({ until: () => received.length > sent }));
        return received.slice(sent);
      }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline)));
    };

    const ids = Query.from(Items).select((r) => ({ id: r.id }));

    const later = Query.from(Items)
      .where((r) => Query.gt(r.id, 1))
      .select((r) => ({ id: r.id }));

    const both = Query.from(Items).select((r) => ({ id: r.id, kind: r.kind }));

    return Effect.gen(function* () {
      const first = yield* reopen(ids, 1);
      const narrowed = yield* reopen(later, 2);
      const widened = yield* reopen(both, 3);
      const settled = yield* reopen(both, 4);
      const dropped = yield* reopen(later, 5);
      expect(first).toEqual([[{ _tag: "Insert", row: { id: 1 } }]]);

      expect(narrowed).toEqual([
        [
          { _tag: "Remove", row: { id: 1 } },
          { _tag: "Insert", row: { id: 2 } },
        ],
      ]);

      expect(widened).toEqual([
        [1, 2, 3].map((id) => ({ _tag: "Insert", row: { id, kind: "k" } })),
      ]);

      expect(settled).toEqual([[{ _tag: "Insert", row: { id: 4, kind: "k" } }]]);
      // The deliveries with these columns left the destination with only the second item.
      expect(dropped).toEqual([[3, 4, 5].map((id) => ({ _tag: "Insert", row: { id } }))]);
    }).pipe(Effect.provide(Sql));
  },
);

// SQLite limits how many tables one statement reads through its views, so a query over
// every function of a pipeline can work for two of them and fail for twenty. The statements
// depend on the functions a pipeline declares, so only one needs any calls.
it.effect(
  "work over many functions and pipelines fits in Durable Object SQL limits",
  () =>
    Effect.gen(function* () {
      const Increment = Fn.make("Increment", {
        input: Schema.Int,
        output: Schema.Int,
        run: (n) => Effect.succeed(n + 1),
      });

      const Numbers = Inbox.make("Numbers", { schema: Schema.Struct({ n: Schema.Int }) });

      const scales = Array.from({ length: 20 }, (_, index) =>
        Fn.make(`Scale${index}`, {
          input: Schema.Int,
          output: Schema.Int,
          run: (n) => Effect.map(Increment(n), (next) => next * index),
        }),
      );

      const views = scales.map((scale, index) =>
        View.make(`${scale.id}View`, {
          query: Query.from(Numbers)
            .where(({ n }) => eq(n, index))
            .select(({ n }) => ({ n, scaled: scale.call(n) })),
        }),
      );

      // One statement looks up the answers of every function that a row can call.
      const Chosen = View.make("Chosen", {
        query: Query.from(Numbers).select(({ n }) =>
          Rec.fromEntries(
            scales
              .slice(0, 9)
              .map((scale, index) => [
                scale.id,
                Query.caseWhen(eq(n, index), scale.call(n)).else(0),
              ]),
          ),
        ),
      });

      const outboxes = views.map((view) =>
        Outbox.make(`${view.id}Outbox`, {
          query: Query.from(view).select((row) => row),
          to: () => Effect.void,
        }),
      );

      const declare = <const Name extends string>(name: Name) =>
        Pipeline.make(name, {
          inboxes: [Numbers],
          functions: [Increment, ...scales],
          views: [...views, Chosen],
          outboxes,
        });

      const First = declare("First");
      const Second = declare("Second");
      const worker = Worker.make(Increment, ...scales, ...outboxes);
      const Engine = LocalPipelineEngine.layerSql(worker);
      const files = yield* FileSystem.FileSystem;
      const filename = yield* files.makeTempFileScoped();
      const statements = new Set<string>();

      yield* Effect.gen(function* () {
        for (const pipeline of [yield* First, yield* Second]) {
          yield* pipeline.evaluate(Numbers.insert([{ n: 1 }, { n: 1 }]));

          for (const [index, view] of views.entries()) {
            const rows = yield* pipeline.snapshot(view);
            const row = { n: 1, scaled: 2 };
            expect(rows).toEqual(index === 1 ? [row, row] : []);
          }

          const [chosen] = yield* pipeline.snapshot(Chosen);
          expect(chosen).toMatchObject({ Scale0: 0, Scale1: 2, Scale8: 0 });
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(First.layer, Second.layer).pipe(
            Layer.provide(Engine),
            Layer.provide(SqliteClient.layer({ filename })),
          ),
        ),
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          statements.add(statement.compile()[0]);
          return Effect.succeed(statement);
        }),
      );

      // The limits that workerd sets.
      const limited = new DatabaseSync(filename, {
        limits: {
          sqlLength: 100_000,
          column: 100,
          exprDepth: 100,
          compoundSelect: 5,
          vdbeOp: 250_000,
          functionArg: 127,
          variableNumber: 100,
        },
      });

      yield* Effect.addFinalizer(() => Effect.sync(() => limited.close()));
      const queries = [...statements].filter((sql) => !/^\s*CREATE/.test(sql));
      expect(queries).not.toHaveLength(0);

      for (const sql of queries) {
        expect(() => limited.prepare(sql), sql.slice(0, 300)).not.toThrow();
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  { timeout: 15_000 },
);
