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
  View,
  Worker,
  eq,
} from "@tractorbeam/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlStorage from "../src/internal/sqlStorage.ts";
import { Storage, table, Transaction } from "../src/internal/storage.ts";

const Sql = SqliteClient.layer({ filename: ":memory:" });

const Requests = Inbox.make("Requests", {
  schema: Schema.Struct({ id: Schema.String, text: Schema.String }),
});

const a = { id: "a", text: "hello" };
const b = { id: "b", text: "hello" };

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

      const receipt = yield* service.send(Events, "one", [row(1, "hello"), row(1, "hello", "b")]);
      yield* receipt.await;

      return yield* service.snapshot(Results);
    }).pipe(Effect.provide(Engine));

    expect(start.rows).toEqual([{ analysis: "HELLO/1" }, { analysis: "HELLO/1" }]);
    expect(decodes).toBe(1);

    yield* Effect.gen(function* () {
      const service = yield* pipeline;
      const restored = yield* service.snapshot(Results);
      expect(restored).toEqual(start);

      const calls = yield* service.query(
        Query.from(Normalize.logicalCalls).select((r) => ({ status: r.status })),
      );

      expect(calls).toEqual([{ status: { _tag: "Succeeded", value: "HELLO" } }]);
      const receipt = yield* service.send(Events, "two", [row(2, "deleted")]);
      yield* receipt.await;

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

for (const interrupted of ["parent", "child", "rejected child"]) {
  it.effect(
    `reopening a nested call reuses its first result and backs off only the unfinished call: ${interrupted}`,
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        let reads = 0;
        const attempts: number[] = [];

        const first = Fn.make("First", {
          input: Schema.Struct({ text: Schema.String }),
          output: Schema.String,
          run: ({ text }) => Effect.sync(() => `${text}/${++reads}`),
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
            const value = yield* first({ text });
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

        const Engine = LocalPipelineEngine.layerSql(pipeline);

        const calls = Query.from(parent.logicalCalls).select((r) => ({
          id: r.logicalCallId,
          status: r.status,
        }));

        const dependencies = Query.from(parent.dependencies).select((edge) => edge);
        const physical = Query.from(parent.physicalCalls).select((p) => p);

        const { id, edges } = yield* Effect.gen(function* () {
          const service = yield* pipeline;
          const receipt = yield* service.send(Requests, "one", [a]);

          if (interrupted === "rejected child") {
            const failure = yield* Effect.flip(receipt.await);

            const queryFailure = yield* Effect.flip(
              service.query(Query.from(results).select((r) => r)),
            );

            expect(failure).toMatchObject({ cause: { reason: "WrongResultCount" } });
            expect(queryFailure).toEqual(failure);
          } else {
            yield* Deferred.await(started);
          }

          const rows = yield* service.query(calls);

          expect(rows[0]!.status).toEqual({
            _tag: interrupted === "parent" ? "Running" : "Suspended",
          });

          const edges = yield* service.query(dependencies);
          expect(edges).toHaveLength(interrupted === "parent" ? 1 : 2);
          return { id: rows[0]!.id, edges };
        }).pipe(Effect.provide(Engine));

        yield* Effect.gen(function* () {
          const service = yield* pipeline;
          const receipt = yield* service.send(Requests, "one", []);
          yield* TestClock.adjust(999);
          expect(attempts).toEqual([1]);
          yield* TestClock.adjust(1);
          yield* receipt.await;
          const snapshot = yield* service.snapshot(results);
          const rows = yield* service.query(calls);
          expect(snapshot.rows).toEqual([{ text: "hello/1" }]);
          expect(rows).toEqual([{ id, status: { _tag: "Succeeded", value: "hello/1" } }]);
          expect(reads).toBe(1);
          expect(attempts).toEqual([1, 2]);

          const restored = yield* service.query(dependencies);
          const invocations = yield* service.query(physical);
          expect(restored).toEqual(edges);
          expect(invocations).toHaveLength(3);

          for (const edge of restored) {
            expect(edge.parentLogicalCallId).toBe(id);

            expect(invocations.find((p) => p.physicalCallId === edge.physicalCallId)).toMatchObject(
              {
                status: "completed",
                calls: [{ logicalCallId: id, attempt: 1 }],
              },
            );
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
        const receipt = yield* service.send(Requests, "one", [a, { ...b, text: "hi" }]);
        const failure = yield* Effect.flip(receipt.await);
        expect(failure).toMatchObject({ cause: { reason: "WrongResultCount" } });

        expect(executions).toHaveLength(1);
      }).pipe(Effect.provide(Engine));

      yield* Effect.gen(function* () {
        const service = yield* pipeline;

        if (maxAttempts === 2) {
          yield* Deferred.await(resumed);
        }

        const rows = yield* service.query(Query.from(scores).select((r) => r));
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
          retry: { maxAttempts },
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

        const results = View.make("Results", {
          query: Query.from(Requests).select((r) => ({ text: analyze.call(r.text) })),
        });

        const pipeline = Pipeline.make("Resume", {
          inboxes: [Requests],
          functions: [analyze],
          views: [results],
          outboxes: [],
        });

        const Engine = LocalPipelineEngine.layerSql(pipeline);

        yield* Effect.gen(function* () {
          const service = yield* pipeline;
          yield* service.send(Requests, "one", [a]);
          yield* Deferred.await(started);
        }).pipe(Effect.provide(Engine));

        yield* Effect.gen(function* () {
          const service = yield* pipeline;

          if (maxAttempts === 2) {
            yield* Deferred.await(resumed);
          }

          const calls = yield* service.query(Query.from(analyze.logicalCalls).select((r) => r));
          expect(calls).toHaveLength(1);

          if (maxAttempts === 1) {
            expect(calls[0]!.status).toEqual({ _tag: "Indeterminate" });
          } else {
            const rows = yield* service.query(Query.from(results).select((r) => r));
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

it.effect("a failed outbox delivery survives engine replacement with the original identity", () => {
  const replayed = Deferred.makeUnsafe<void>();
  const ids: string[] = [];
  const executions: Execution["Service"][] = [];

  const Send = Outbox.make("Send", {
    query: Query.from(Requests).select((r) => ({ id: r.id })),
    to: (batch) =>
      Effect.gen(function* () {
        ids.push(batch.deliveryId);
        const execution = yield* Execution;
        executions.push(execution);

        if (ids.length === 1) {
          return yield* Effect.fail("lost acknowledgement");
        }

        yield* Deferred.succeed(replayed, undefined);
      }),
  });

  const pipeline = Pipeline.make("Notify", {
    inboxes: [Requests],
    functions: [],
    outboxes: [Send],
  });

  const run = Effect.gen(function* () {
    const engine = yield* pipeline;

    if (ids.length === 1) {
      yield* Deferred.await(replayed);
    }

    const unreadable = yield* Effect.flip(
      engine.snapshot(View.make("Send", { query: Send.query })),
    );

    expect(unreadable._tag).toBe("EngineError");
    const receipt = yield* engine.send(Requests, "one", [a]);
    yield* receipt.await;
    return receipt.id;
  }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline)));

  return Effect.gen(function* () {
    yield* Effect.flip(run);
    const accepted = yield* run;
    const duplicate = yield* run;
    expect(duplicate).toBe(accepted);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    expect(executions.map((e) => e.attempts[0].attempt)).toEqual([1, 2]);

    expect(executions[0]!.attempts[0].logicalCallId).toEqual(
      executions[1]!.attempts[0].logicalCallId,
    );

    expect(executions[0]!.physicalCallId).not.toBe(executions[1]!.physicalCallId);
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
