import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect, it } from "@effect/vitest";
import { Engine, LocalEngine, SqlDatabase } from "@tractorbeam/engine";
import {
  Execution,
  Fn,
  Inbox,
  Outbox,
  Pipeline,
  Query,
  View,
  Worker,
  and,
  eq,
  gt,
} from "@tractorbeam/sdk";
import { Database, table } from "@tractorbeam/sdk/internal/Database";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const Sql = SqlDatabase.layer.pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" })));

const Requests = Inbox.make("Requests", {
  schema: Schema.Struct({ id: Schema.String, text: Schema.String }),
});

const a = { id: "a", text: "hello" };
const b = { id: "b", text: "hello" };

const Events = Inbox.make("Events", {
  schema: Schema.Struct({ id: Schema.String, at: Schema.Finite, value: Schema.String }),
});

const row = (at: number, value: string, id = "a") => [{ id, at, value }, 1n] as const;

it.effect("non-finite inputs fail as EngineError without consuming the receipt", () => {
  const Raw = Inbox.make("Raw", { schema: Schema.Struct({ value: Schema.Unknown }) });
  const pipeline = Pipeline.make("Numbers", { inboxes: [Raw], functions: [], outboxes: [] });

  const Live = LocalEngine.layer(pipeline, "1").pipe(
    Layer.provide(Sql),
    Layer.provide(Worker.from(pipeline).layer),
  );

  return Effect.gen(function* () {
    const engine = yield* Engine.Engine;

    for (const value of [NaN, Infinity, -Infinity]) {
      const failed = yield* Effect.flip(engine.append(Raw, "one", [[{ value }, 1n]]));
      expect(failed.cause).toBeInstanceOf(TypeError);
    }

    yield* engine.append(Raw, "one", [[{ value: 1 }, 1n]]);
  }).pipe(Effect.provide(Live));
});

it.effect(
  "latestBy rejects duplicate orders even below the maximum, independent of arrival order",
  () => {
    const Latest = View.make("Latest", {
      query: Query.from(Events)
        .latestBy(
          (r) => r.id,
          (r) => r.at,
        )
        .select((r) => ({ id: r.id })),
    });

    const pipeline = Pipeline.make("Ordering", {
      inboxes: [Events],
      functions: [],
      views: [Latest],
      outboxes: [],
    });

    const Live = LocalEngine.layer(pipeline, "1").pipe(
      Layer.provide(Sql),
      Layer.provide(Worker.from(pipeline).layer),
    );

    return Effect.gen(function* () {
      const engine = yield* Engine.Engine;
      const x = row(3, "x");
      const y = row(3, "y");
      const z = row(5, "z");
      yield* engine.append(Events, "ok", [row(3, "other", "b")]);

      for (const delta of [
        [z, x, y],
        [x, y, z],
      ]) {
        const failed = yield* Effect.flip(engine.append(Events, "tie", delta));
        expect(failed.cause).toEqual(new Error("latestBy needs a unique order"));
      }

      yield* engine.append(Events, "tie", [x, z]);
    }).pipe(Effect.provide(Live));
  },
);

it.effect(
  "a rejected predicate skips expensive calls and a tagged failure survives later appends",
  () => {
    class Denied extends Schema.TaggedError<Denied>()("Denied", { reason: Schema.String }) {}
    const calls: string[] = [];

    const Score = Fn.make("Score", {
      input: Schema.String,
      output: Schema.Finite,
      error: Denied,
      run: (text) =>
        Effect.suspend(() => {
          calls.push(text);
          return text === "hello"
            ? Effect.fail(Denied.make({ reason: "blocked" }))
            : Effect.succeed(1);
        }),
    });

    const query = Query.from(Requests)
      .where((r) => and(eq(r.id, "a"), gt(Score.call(r.text), 0)))
      .select((r) => ({ text: r.text }));

    const pipeline = Pipeline.make("Scoring", {
      inboxes: [Requests],
      functions: [Score],
      views: [View.make("Scores", { query })],
      outboxes: [],
    });

    const Live = LocalEngine.layer(pipeline, "1").pipe(
      Layer.provide(Sql),
      Layer.provide(Worker.from(pipeline).layer),
      Layer.provide(Score.Live),
    );

    return Effect.gen(function* () {
      const engine = yield* Engine.Engine;
      yield* engine.append(Requests, "skip", [[{ ...b, text: "skip" }, 1n]]);
      yield* engine.append(Requests, "deny", [[a, 1n]]);
      yield* engine.append(Requests, "deny", [[a, 1n]]);
      yield* engine.append(Requests, "accept", [[{ ...a, text: "pass" }, 1n]]);
      expect(calls).toEqual(["hello", "pass"]);
      const snapshot = yield* engine.snapshot(query);
      expect(snapshot.rows).toEqual([[{ text: "pass" }, 1n]]);
    }).pipe(Effect.provide(Live));
  },
);

it.effect("identical projections in different functions never share work or outcomes", () => {
  const options = { input: Requests.schema, output: Schema.String, key: () => null };
  const calls: string[] = [];

  const Left = Fn.make("Left", {
    ...options,
    run: () =>
      Effect.sync(() => {
        calls.push("left");
        return "left";
      }),
  });

  const Right = Fn.make("Right", {
    ...options,
    run: () =>
      Effect.sync(() => {
        calls.push("right");
        return "right";
      }),
  });

  const query = Query.from(Requests).select((r) => ({ left: Left.call(r), right: Right.call(r) }));

  const pipeline = Pipeline.make("Pair", {
    inboxes: [Requests],
    functions: [Left, Right],
    views: [View.make("Pairs", { query })],
    outboxes: [],
  });

  const Live = LocalEngine.layer(pipeline, "1").pipe(
    Layer.provide(Sql),
    Layer.provide(Worker.from(pipeline).layer),
    Layer.provide(Layer.merge(Left.Live, Right.Live)),
  );

  return Effect.gen(function* () {
    const engine = yield* Engine.Engine;

    yield* engine.append(Requests, "1", [
      [a, 1n],
      [b, 1n],
    ]);

    yield* engine.append(Requests, "2", [[{ id: "c", text: "other" }, 1n]]);
    const snapshot = yield* engine.snapshot(query);
    expect(snapshot.rows).toEqual([[{ left: "left", right: "right" }, 3n]]);
    expect(calls.toSorted()).toEqual(["left", "right"]);
  }).pipe(Effect.provide(Live));
});

for (const memo of [true, false]) {
  it.effect(`shared demand preserves weights and retires according to memo=${memo}`, () => {
    let runs = 0;

    const Score = Fn.make("Score", {
      input: Requests.schema,
      output: Schema.Finite,
      key: (request) => request.text,
      memo,
      run: () => Effect.sync(() => ++runs),
    });

    const query = Query.from(Requests).select((r) => ({ id: r.id, score: Score.call(r) }));
    const Scores = View.make("Scores", { query });

    const pipeline = Pipeline.make("Scoring", {
      inboxes: [Requests],
      functions: [Score],
      views: [Scores],
      outboxes: [],
    });

    const Live = LocalEngine.layer(pipeline, "1").pipe(
      Layer.provide(Sql),
      Layer.provide(Worker.from(pipeline).layer),
      Layer.provide(Score.Live),
    );

    return Effect.gen(function* () {
      const engine = yield* Engine.Engine;

      const commit = yield* engine.append(Requests, "1", [
        [a, 2n],
        [b, 1n],
      ]);

      const replay = yield* engine.append(Requests, "1", [
        [a, 2n],
        [b, 1n],
      ]);

      expect(replay).toBe(commit);
      const start = yield* engine.snapshot(query);

      expect(start.rows).toEqual([
        [{ id: "a", score: 1 }, 2n],
        [{ id: "b", score: 1 }, 1n],
      ]);

      yield* engine.append(Requests, "2", [[a, -1n]]);

      const frames = yield* engine
        .subscribe(query, start.frontier)
        .pipe(Stream.take(1), Stream.runCollect);

      expect(frames[0]?.rows).toEqual([[{ id: "a", score: 1 }, -1n]]);

      yield* engine.append(Requests, "3", [
        [a, -1n],
        [b, -1n],
      ]);

      const empty = yield* engine.snapshot(query);
      expect(empty.rows).toEqual([]);
      expect(runs).toBe(1);
      yield* engine.append(Requests, "4", [[a, 1n]]);
      const again = yield* engine.snapshot(query);
      expect(again.rows).toEqual([[{ id: "a", score: memo ? 1 : 2 }, 1n]]);
      const wrong = yield* engine.subscribe(query, "bad").pipe(Stream.runDrain, Effect.flip);
      expect(wrong._tag).toBe("InvalidFrontier");
    }).pipe(Effect.provide(Live));
  });
}

it.effect("a failed outbox delivery survives engine replacement with the original identity", () => {
  const ids: string[] = [];
  const executions: Execution["Service"][] = [];

  const Send = Outbox.make("Send", {
    query: Query.from(Requests)
      .select((r) => ({ id: r.id }))
      .stream(),
    to: (batch) =>
      Effect.gen(function* () {
        ids.push(batch.deliveryId);
        const execution = yield* Execution;
        executions.push(execution);

        if (ids.length === 1) {
          return yield* Effect.fail("lost acknowledgement");
        }
      }),
  });

  const pipeline = Pipeline.make("Notify", {
    inboxes: [Requests],
    functions: [],
    outboxes: [Send],
  });

  const run = Effect.gen(function* () {
    const engine = yield* Engine.Engine;
    return yield* engine.append(Requests, "one", [[a, 1n]]);
  }).pipe(
    Effect.provide(
      LocalEngine.layer(pipeline, "1").pipe(
        Layer.provide(Worker.from(pipeline).layer),
        Layer.provide(Send.Live),
      ),
    ),
  );

  return Effect.gen(function* () {
    yield* Effect.flip(run);
    const accepted = yield* run;
    const duplicate = yield* run;
    expect(duplicate).toBe(accepted);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    expect(executions.map((e) => e.attempt)).toEqual([1, 2]);
    expect(executions[0]!.logicalCallIds).toEqual(executions[1]!.logicalCallIds);
    expect(executions[0]!.physicalCallId).not.toBe(executions[1]!.physicalCallId);
  }).pipe(Effect.provide(Sql));
});

it.effect("transaction queries see staged inserts and rollback discards every write", () =>
  Effect.gen(function* () {
    const db = yield* Database;
    const rows = table("jobs", Requests.schema);

    const aborted = yield* db
      .commit(
        Effect.gen(function* () {
          yield* rows.insert(a);
          yield* rows.insert(b);

          const found = yield* Query.from(rows)
            .where((r) => eq(r.id, "b"))
            .select((r) => ({ id: r.id }))
            .collect();

          expect(found).toEqual([[{ id: "b" }, 1n]]);
          return yield* Effect.fail("abort");
        }),
      )
      .pipe(Effect.flip);

    expect(aborted).toBe("abort");
    const state = yield* db.snapshot("jobs");
    expect(state.rows).toEqual([]);
  }).pipe(Effect.provide(Sql)),
);
