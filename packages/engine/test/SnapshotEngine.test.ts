import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect, it } from "@effect/vitest";
import { layerMemory, SqlPipelineEngine } from "@tractorbeam/engine";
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
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { Database, table, Transaction } from "../src/internal/Database.ts";
import * as SqlDatabase from "../src/internal/sqlDatabase.ts";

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

for (const backend of ["memory", "sqlite"]) {
  it.effect(`${backend}: downstream functions never consume partial aggregates`, () => {
    const seen: number[] = [];

    const length = Fn.make("Length", {
      input: Schema.String,
      output: Schema.Int,
      run: (text) => Effect.succeed(text.length),
    });

    const record = Fn.make("Record", {
      input: Schema.Int,
      output: Schema.Int,
      run: (n) =>
        Effect.sync(() => {
          seen.push(n);
          return n;
        }),
    });

    const pipeline = Pipeline.make("AggregateCalls", {
      inboxes: [Requests],
      functions: [length, record],
      views: [],
      outboxes: [],
    });

    const live =
      backend === "memory"
        ? layerMemory(pipeline)
        : SqlPipelineEngine.layer(pipeline).pipe(Layer.provide(Sql));

    const totals = Query.from(Requests).aggregate((r) => ({
      total: Query.sum(length.call(r.text)),
    }));

    const query = Query.from(totals).select((t) => ({
      size: record.call(Query.coalesce(t.total, 0)),
    }));

    return Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.append(Requests, "1", [a, b]);
      const result = yield* service.collect(query);
      expect(result).toEqual([{ size: 10 }]);
      expect(seen).toEqual([10]);
    }).pipe(Effect.provide(live));
  });

  it.effect(`${backend}: nested joins resolve both inputs and preserve row multiplicity`, () => {
    const history = View.make("History", {
      query: Query.from(Events).select((e) => ({ id: e.id, cost: e.at })),
    });

    const joined = Query.from(Requests)
      .leftJoin(history, (r, h) => eq(r.id, h.id))
      .select(({ left, right }) => ({ request: left.id, cost: right.cost }));

    const summary = Query.from(joined).aggregate((j) => ({
      rows: Query.count(),
      matched: Query.count(j.cost),
      prices: Query.count(Query.distinct(j.cost)),
      total: Query.sum(j.cost),
      unique: Query.sum(Query.distinct(j.cost)),
    }));

    const pipeline = Pipeline.make("Join", {
      inboxes: [Requests, Events],
      views: [View.make("Summary", { query: summary }), history],
      functions: [],
      outboxes: [],
    });

    const live =
      backend === "memory"
        ? layerMemory(pipeline)
        : SqlPipelineEngine.layer(pipeline).pipe(Layer.provide(Sql));

    return Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.append(Requests, "1", [a, b]);
      const empty = yield* service.snapshot(summary);
      expect(empty.rows).toEqual([{ rows: 2, matched: 0, prices: 0, total: null, unique: null }]);
      yield* service.append(Events, "2", [row(3, "x"), row(3, "y"), row(8, "z", "c")]);
      const result = yield* service.snapshot(summary);
      expect(result.rows).toEqual([{ rows: 3, matched: 2, prices: 1, total: 6, unique: 3 }]);

      const unique = yield* service.collect(
        Query.from(joined)
          .select((j) => ({ cost: j.cost }))
          .distinct(),
      );

      expect(unique).toEqual([{ cost: 3 }, { cost: null }]);

      const matches = yield* service.collect(
        Query.from(Requests)
          .join(history, (r, h) => eq(r.id, h.id))
          .select(({ right }) => ({ cost: right.cost })),
      );

      expect(matches).toEqual([{ cost: 3 }, { cost: 3 }]);

      const present = yield* service.collect(
        Query.from(Requests)
          .semiJoin(history, (r, h) => eq(r.id, h.id))
          .select((r) => ({ id: r.id })),
      );

      const missing = yield* service.collect(
        Query.from(Requests)
          .antiJoin(history, (r, h) => eq(r.id, h.id))
          .select((r) => ({ id: r.id })),
      );

      expect(present).toEqual([{ id: "a" }]);
      expect(missing).toEqual([{ id: "b" }]);

      const pairs = yield* service.collect(
        Query.from(Requests)
          .crossJoin(summary)
          .select(({ left, right }) => ({ id: left.id, rows: right.rows })),
      );

      expect(pairs).toEqual([
        { id: "a", rows: 3 },
        { id: "b", rows: 3 },
      ]);
    }).pipe(Effect.provide(live));
  });

  it.effect(`${backend}: running totals use partition order independently of arrival order`, () => {
    const pipeline = Pipeline.make("Window", {
      inboxes: [Events],
      functions: [],
      views: [],
      outboxes: [],
    });

    const live =
      backend === "memory"
        ? layerMemory(pipeline)
        : SqlPipelineEngine.layer(pipeline).pipe(Layer.provide(Sql));

    const usage = Query.from(Events).select((e) => ({
      id: e.id,
      at: e.at,
      paid: Query.when(e.deleted, 0).otherwise(Query.mul(e.at, 2)),
    }));

    const running = Query.from(usage).select((u) => ({
      id: u.id,
      at: u.at,
      spent: Query.sum(u.paid).over({ partitionBy: u.id, orderBy: u.at }),
    }));

    const debt = Query.from(running)
      .where((u) => gt(u.at, 1))
      .select((u) => ({
        id: u.id,
        debt: Query.greatest(Query.sub(Query.coalesce(u.spent, 0), u.at), 0),
      }));

    return Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.append(Events, "1", [row(3, "x"), row(3, "deleted", "b"), row(1, "y")]);
      const result = yield* service.collect(debt);

      expect(result).toEqual([
        { id: "a", debt: 5 },
        { id: "b", debt: 0 },
      ]);

      yield* service.append(Events, "2", [row(3, "tie")]);
      const failed = yield* Effect.flip(service.collect(debt));
      expect(failed._tag).toBe("EngineError");
    }).pipe(Effect.provide(live));
  });

  it.effect(`${backend}: grouped summaries track replacements and preserve multiplicity`, () => {
    const totals = current
      .groupBy((e) => ({ label: e.value }))
      .aggregate((e) => ({
        copies: Query.count(),
        total: Query.sum(e.at),
        first: Query.min(e.at),
        last: Query.max(e.at),
      }));

    const summary = Query.from(Events).aggregate((e) => ({
      copies: Query.count(),
      ids: Query.count(Query.distinct(e.id)),
      total: Query.sum(e.at),
      first: Query.min(e.at),
      last: Query.max(e.at),
    }));

    const pipeline = Pipeline.make("Aggregate", {
      inboxes: [Events],
      functions: [],
      views: [View.make("Totals", { query: totals })],
      outboxes: [],
    });

    const live =
      backend === "memory"
        ? layerMemory(pipeline)
        : SqlPipelineEngine.layer(pipeline).pipe(Layer.provide(Sql));

    return Effect.gen(function* () {
      const service = yield* pipeline;
      const empty = yield* service.collect(summary);
      expect(empty).toEqual([{ copies: 0, ids: 0, total: null, first: null, last: null }]);
      const grouped = yield* service.collect(totals);
      expect(grouped).toEqual([]);
      yield* service.append(Events, "1", [row(2, "x"), row(5, "x", "b"), row(1, "y", "c")]);
      const before = yield* service.snapshot(totals);
      expect(before.rows).toContainEqual({ label: "x", copies: 2, total: 7, first: 2, last: 5 });
      yield* service.append(Events, "2", [row(6, "y"), row(7, "deleted", "b")]);
      const after = yield* service.snapshot(totals);
      expect(after.rows).toEqual([{ label: "y", copies: 2, total: 7, first: 1, last: 6 }]);
      const all = yield* service.collect(summary);
      expect(all).toEqual([{ copies: 5, ids: 3, total: 21, first: 1, last: 7 }]);
    }).pipe(Effect.provide(live));
  });

  it.effect(`${backend}: one-shot queries share demand without publishing results`, () => {
    const calls: string[] = [];

    const label = (id: string, memo: boolean) =>
      Fn.make(id, {
        input: Schema.String,
        output: Schema.String,
        memo,
        run: (text) =>
          Effect.sync(() => {
            calls.push(id);
            return text.toUpperCase();
          }),
      });

    const Cached = label("Cached", true);
    const Fresh = label("Fresh", false);
    const texts = Query.from(Requests).select((r) => ({ text: r.text }));
    const Texts = View.make("Texts", { query: texts });

    const query = Query.from(Texts).select((r) => ({
      cached: Cached.call(r.text),
      fresh: Fresh.call(r.text),
    }));

    let deliveries = 0;

    const Mirror = Outbox.make("Mirror", {
      query: texts.stream(),
      to: () =>
        Effect.sync(() => {
          deliveries++;
        }),
    });

    const pipeline = Pipeline.make("AdHoc", {
      inboxes: [Requests],
      functions: [Cached, Fresh],
      views: [Texts],
      outboxes: [Mirror],
    });

    const live =
      backend === "memory"
        ? layerMemory(pipeline)
        : SqlPipelineEngine.layer(pipeline).pipe(Layer.provide(Sql));

    return Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.append(Requests, "1", [a, b]);
      const before = yield* service.snapshot(texts);
      expect(calls).toEqual([]);
      const result = { cached: "HELLO", fresh: "HELLO" };
      const first = yield* service.collect(query);
      const second = yield* service.collect(query);
      expect(first).toEqual([result, result]);
      expect(second).toEqual([result, result]);

      const direct = yield* service.collect(
        Query.from(Requests).select((r) => ({ value: Cached.call(r.text) })),
      );

      expect(direct).toEqual([{ value: "HELLO" }, { value: "HELLO" }]);

      expect(calls.sort()).toEqual(["Cached", "Fresh", "Fresh"]);
      const after = yield* service.snapshot(texts);
      expect(after).toEqual(before);
      expect(deliveries).toBe(1);
      const unpublished = yield* Effect.flip(service.snapshot(query));
      const unknown = yield* Effect.flip(service.collect(current.select((r) => ({ id: r.id }))));
      expect(unpublished._tag).toBe("EngineError");
      expect(unknown._tag).toBe("EngineError");
    }).pipe(Effect.provide(live));
  });

  it.effect(`${backend}: append-only history drives replacements and deletions atomically`, () => {
    const history = Query.from(Events).select((e) => ({ at: e.at }));
    const latest = current.select((e) => ({ value: e.value }));
    const batches: (readonly Query.Change<{ value: string }>[])[] = [];

    const Mirror = Outbox.make("Mirror", {
      query: latest.materialize(),
      to: ({ changes }) =>
        Effect.sync(() => {
          batches.push(changes);
        }),
    });

    const pipeline = Pipeline.make("CDC", {
      inboxes: [Events],
      functions: [],
      views: [View.make("History", { query: history })],
      outboxes: [Mirror],
    });

    const Live =
      backend === "memory"
        ? layerMemory(pipeline)
        : SqlPipelineEngine.layer(pipeline).pipe(Layer.provide(Sql));

    return Effect.gen(function* () {
      const service = yield* pipeline;
      const empty = yield* service.snapshot(latest);
      yield* service.append(Events, "1", [row(1, "draft")]);
      yield* service.append(Events, "3", [row(3, "published")]);
      yield* service.append(Events, "2", [row(2, "late")]);

      const frames = yield* service
        .subscribe(latest, empty.frontier)
        .pipe(Stream.take(1), Stream.runCollect);

      expect(frames[0]?.changes).toEqual([{ _tag: "Insert", row: { value: "published" } }]);
      yield* service.append(Events, "4", [row(4, "deleted")]);
      const final = yield* service.snapshot(latest);
      const log = yield* service.snapshot(history);
      expect(final.rows).toEqual([]);
      expect(log.rows).toHaveLength(4);

      expect(batches).toEqual([
        [{ _tag: "Insert", row: { value: "draft" } }],
        [
          { _tag: "Remove", row: { value: "draft" } },
          { _tag: "Insert", row: { value: "published" } },
        ],
        [{ _tag: "Remove", row: { value: "published" } }],
      ]);
    }).pipe(Effect.provide(Live));
  });
}

it.effect(
  "the engine batches distinct calls by implementation key and joins results by position",
  () => {
    const batches: string[][] = [];

    const Label = Fn.make("Label", {
      input: Requests.schema,
      output: Schema.String,
      batch: { maxSize: 3, maxWait: "1 second", key: ["text"] },
      run: (inputs) =>
        Effect.sync(() => {
          batches.push(inputs.map((i) => i.id));
          return inputs.map((i) => i.id.toUpperCase());
        }),
    });

    const query = Query.from(Requests).select((r) => ({ id: r.id, label: Label.call(r) }));

    const pipeline = Pipeline.make("Labels", {
      inboxes: [Requests],
      functions: [Label],
      views: [View.make("Labeled", { query })],
      outboxes: [],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;

      yield* service.append(Requests, "batch", [a, a, b, { id: "c", text: "other" }]);

      expect(batches).toEqual([["a", "b"], ["c"]]);
      const snapshot = yield* service.snapshot(query);

      expect(snapshot.rows).toEqual([
        { id: "a", label: "A" },
        { id: "a", label: "A" },
        { id: "b", label: "B" },
        { id: "c", label: "C" },
      ]);
    }).pipe(Effect.provide(layerMemory(pipeline)));
  },
);

it.effect(
  "recovery recomputes normalization and removes one duplicate without repeating analysis",
  () => {
    let decodes = 0;
    let analyses = 0;

    const Normalize = Fn.make("Normalize", {
      input: Events.schema,
      key: ["value"],
      output: Schema.String,
    });

    const normalize = Normalize.implement({
      execution: "recomputable",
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

    const pipeline = Pipeline.make("Recovery", {
      inboxes: [Events],
      functions: [Normalize, Analyze],
      views: [View.make("Results", { query }), normalized],
      outboxes: [],
    });

    const Engine = pipeline.layer.pipe(
      Layer.provide(SqlPipelineEngine.layer(Worker.make(normalize, Analyze))),
    );

    return Effect.gen(function* () {
      const start = yield* Effect.gen(function* () {
        const service = yield* pipeline;

        yield* service.append(Events, "one", [row(1, "hello"), row(1, "hello", "b")]);

        return yield* service.snapshot(query);
      }).pipe(Effect.provide(Engine));

      expect(start.rows).toEqual([{ analysis: "HELLO/1" }, { analysis: "HELLO/1" }]);
      expect(decodes).toBe(1);

      yield* Effect.gen(function* () {
        const service = yield* pipeline;
        const restored = yield* service.snapshot(query);
        expect(restored).toEqual(start);
        yield* service.append(Events, "two", [row(2, "deleted")]);

        const changes = yield* service
          .subscribe(query, start.frontier)
          .pipe(Stream.take(1), Stream.runCollect);

        expect(changes[0]?.changes).toEqual([{ _tag: "Remove", row: { analysis: "HELLO/1" } }]);
      }).pipe(Effect.provide(Engine));

      expect(decodes).toBe(2);
      expect(analyses).toBe(1);
    }).pipe(Effect.provide(Sql));
  },
);

it.effect("registration dies on missing workers even for unreferenced functions", () => {
  const Unused = Fn.make("Unused", { input: Schema.String, output: Schema.String });
  const pipeline = Pipeline.make("Namespace", { inboxes: [], functions: [Unused], outboxes: [] });
  return Effect.gen(function* () {
    const exit = yield* pipeline.layer.pipe(Layer.build, Effect.exit);
    expect(exit).toEqual(Exit.die("Missing worker procedure: Unused"));
  }).pipe(Effect.provide(layerMemory(Worker.make())));
});

it.effect("named pipelines on one engine isolate inbox rows and receipts", () => {
  const members = { inboxes: [Requests], functions: [], outboxes: [] };
  const East = Pipeline.make("East", members);
  const West = Pipeline.make("West", members);
  const Live = Layer.merge(East.layer, West.layer).pipe(Layer.provide(layerMemory(Worker.make())));
  const ids = Query.from(Requests).select((r) => ({ id: r.id }));
  return Effect.gen(function* () {
    const east = yield* East;
    const west = yield* West;
    yield* east.append(Requests, "one", [a]);
    yield* west.append(Requests, "one", [b]);
    const eastRows = yield* east.collect(ids);
    const westRows = yield* west.collect(ids);
    expect(eastRows).toEqual([{ id: "a" }]);
    expect(westRows).toEqual([{ id: "b" }]);
  }).pipe(Effect.provide(Live));
});

it.effect("non-finite inputs fail as EngineError without consuming the receipt", () => {
  const Raw = Inbox.make("Raw", { schema: Schema.Struct({ value: Schema.Unknown }) });
  const pipeline = Pipeline.make("Numbers", { inboxes: [Raw], functions: [], outboxes: [] });

  const Live = layerMemory(pipeline);

  return Effect.gen(function* () {
    const engine = yield* pipeline;

    for (const value of [NaN, Infinity, -Infinity]) {
      const failed = yield* Effect.flip(engine.append(Raw, "one", [{ value }]));
      expect(failed.cause).toBeInstanceOf(TypeError);
    }

    yield* engine.append(Raw, "one", [{ value: 1 }]);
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

    const Live = layerMemory(pipeline);

    return Effect.gen(function* () {
      const engine = yield* pipeline;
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

    const Live = layerMemory(pipeline);

    return Effect.gen(function* () {
      const engine = yield* pipeline;
      yield* engine.append(Requests, "skip", [{ ...b, text: "skip" }]);
      yield* engine.append(Requests, "deny", [a]);
      yield* engine.append(Requests, "deny", [a]);
      yield* engine.append(Requests, "accept", [{ ...a, text: "pass" }]);
      expect(calls).toEqual(["hello", "pass"]);
      const snapshot = yield* engine.snapshot(query);
      expect(snapshot.rows).toEqual([{ text: "pass" }]);
    }).pipe(Effect.provide(Live));
  },
);

it.effect("identical projections in different functions never share work or outcomes", () => {
  const options = { input: Requests.schema, output: Schema.String, key: [] } as const;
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

  const Live = layerMemory(pipeline);

  return Effect.gen(function* () {
    const engine = yield* pipeline;

    yield* engine.append(Requests, "1", [a, b]);

    yield* engine.append(Requests, "2", [{ id: "c", text: "other" }]);
    const snapshot = yield* engine.snapshot(query);
    expect(snapshot.rows).toEqual(Array(3).fill({ left: "left", right: "right" }));
    expect(calls.toSorted()).toEqual(["left", "right"]);
  }).pipe(Effect.provide(Live));
});

for (const memo of [true, false]) {
  it.effect(`shared demand retires after the last deletion according to memo=${memo}`, () => {
    let runs = 0;

    const Score = Fn.make("Score", {
      input: Events.schema,
      output: Schema.Finite,
      key: ["value"],
      memo,
      run: () => Effect.sync(() => ++runs),
    });

    const query = current.select((r) => ({ id: r.id, score: Score.call(r) }));
    const Scores = View.make("Scores", { query });

    const pipeline = Pipeline.make("Scoring", {
      inboxes: [Events],
      functions: [Score],
      views: [Scores],
      outboxes: [],
    });

    const Live = layerMemory(pipeline);

    return Effect.gen(function* () {
      const engine = yield* pipeline;

      const events = [row(1, "hello"), row(1, "hello", "b")];
      const commit = yield* engine.append(Events, "1", events);
      const replay = yield* engine.append(Events, "1", events);

      expect(replay).toBe(commit);
      const start = yield* engine.snapshot(query);

      expect(start.rows).toEqual([
        { id: "a", score: 1 },
        { id: "b", score: 1 },
      ]);

      yield* engine.append(Events, "2", [row(2, "deleted")]);

      const frames = yield* engine
        .subscribe(query, start.frontier)
        .pipe(Stream.take(1), Stream.runCollect);

      expect(frames[0]?.changes).toEqual([{ _tag: "Remove", row: { id: "a", score: 1 } }]);

      yield* engine.append(Events, "3", [row(2, "deleted", "b")]);

      const empty = yield* engine.snapshot(query);
      expect(empty.rows).toEqual([]);
      expect(runs).toBe(1);
      yield* engine.append(Events, "4", [row(3, "hello")]);
      const again = yield* engine.snapshot(query);
      expect(again.rows).toEqual([{ id: "a", score: memo ? 1 : 2 }]);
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
    const engine = yield* pipeline;
    const unreadable = yield* Effect.flip(engine.snapshot(Send.query));
    expect(unreadable._tag).toBe("EngineError");
    return yield* engine.append(Requests, "one", [a]);
  }).pipe(Effect.provide(SqlPipelineEngine.layer(pipeline)));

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

          const tx = yield* Transaction;

          const found = yield* tx.collect(
            Query.from(rows)
              .where((r) => eq(r.id, "b"))
              .select((r) => ({ id: r.id })),
          );

          expect(found).toEqual([{ id: "b" }]);
          return yield* Effect.fail("abort");
        }),
      )
      .pipe(Effect.flip);

    expect(aborted).toBe("abort");
    const state = yield* db.snapshot("jobs");
    expect(state.rows).toEqual([]);
  }).pipe(Effect.provide(SqlDatabase.layer.pipe(Layer.provide(Sql)))),
);
