import { expect, it } from "@effect/vitest";
import {
  LocalPipelineEngine,
  Execution,
  Fn,
  Inbox,
  Pipeline,
  Query,
  View,
  and,
  eq,
  gt,
} from "@tractorbeam/pipelines";
import * as Arbitrary from "effect/Arbitrary";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Scheduler from "../src/internal/scheduling/scheduler.ts";
import { Sql } from "./sqlite.ts";

const Requests = Inbox.make("Requests", {
  schema: Schema.Struct({ id: Schema.String, text: Schema.String }),
});

const a = { id: "a", text: "hello" };
const b = { id: "b", text: "hello" };

it.effect("only keyed inboxes discard repeats across initial rows and later inserts", () => {
  const changed = { ...a, text: "changed" };
  const initial = [a, changed] as const;
  const keyed = Inbox.make("Keyed", { initial, key: (row) => row.id });
  const all = Inbox.make("All", { initial });
  const pipeline = Pipeline.make("Inputs", { inboxes: [keyed, all], functions: [], outboxes: [] });

  return Effect.gen(function* () {
    const service = yield* pipeline;
    const more = [changed, b, { ...b, text: "changed" }];
    yield* service.evaluate(keyed.insert(more));
    yield* service.evaluate(all.insert(more));
    const unique = yield* service.evaluate(Query.from(keyed).select((row) => row));
    const every = yield* service.evaluate(Query.from(all).select((row) => row));
    expect(unique).toEqual([a, b]);
    expect(every).toEqual([...initial, ...more]);
  }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));
});

it.effect(
  "an earlier input joins a shared call even when the later input requested it first",
  () => {
    const allowFirst = Deferred.makeUnsafe<void>();
    const started = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    let calls = 0;

    const read = Fn.make("Read", {
      input: Requests.schema,
      output: Schema.String,
      run: (r) =>
        r.id === a.id ? Effect.as(Deferred.await(allowFirst), r.text) : Effect.succeed(r.text),
    });

    const embed = Fn.make("Embed", {
      input: Schema.String,
      output: Schema.String,
      run: (text) =>
        Effect.gen(function* () {
          calls++;
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
          return text;
        }),
    });

    const texts = View.make("Texts", {
      query: Query.from(Requests).select((r) => ({ text: read.call(r) })),
    });

    const embeddings = View.make("Embeddings", {
      query: Query.from(texts).select((r) => ({ value: embed.call(r.text) })),
    });

    const pipeline = Pipeline.make("Shared", {
      inboxes: [Requests],
      functions: [read, embed],
      views: [texts, embeddings],
      outboxes: [],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;
      const first = yield* service.evaluate(Requests.insert([a]), { wait: false });

      yield* service.evaluate(Requests.insert([b]), { wait: false }).pipe(Effect.asVoid);

      yield* Deferred.await(started);
      yield* Deferred.succeed(allowFirst, undefined);
      yield* service.snapshot(texts).pipe(Effect.repeat({ until: (s) => s.rows.length === 2 }));
      const wait = yield* Effect.forkChild(first, { startImmediately: true });
      expect(wait.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(release, undefined);
      yield* first;
      const snapshot = yield* service.snapshot(embeddings);
      expect(snapshot.rows).toHaveLength(2);
      expect(calls).toBe(1);
    }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));
  },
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

it.effect.prop(
  "arbitrary scheduler groupings preserve each RPC result and execution identity",
  {
    keys: Arbitrary.array(Arbitrary.schema(Schema.Literals(["a", "b", "c"])), { maxLength: 24 }),
    maxSize: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })),
    choices: Arbitrary.array(
      Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000 }))),
      { minLength: 1, maxLength: 16 },
    ),
  },
  ({ keys, maxSize, choices }) => {
    let turn = 0;
    const choose = (n: number) => choices[turn++ % choices.length]! % n;
    const inputs = keys.map((text, id) => ({ text, id: String(id) }));
    const planned: string[][] = [];
    const started: string[][] = [];
    const physical = new Set<string>();
    const logical = new Set<string>();

    const Scattered = Layer.succeed(Scheduler.Scheduler, {
      select: ({ pending }) =>
        Effect.sync(() => {
          // IDs are queue positions, and the queue holds the inputs not yet planned, in order.
          const waiting = inputs.filter(({ id }) => !planned.flat().includes(id));
          const first = pending[choose(pending.length)]!;
          const size = 1 + choose(first.maxSize);
          const peers = choose(2) ? pending.toReversed() : pending;
          const calls: [number, ...number[]] = [first.id];

          for (const { id } of peers) {
            if (
              calls.length < size &&
              id !== first.id &&
              waiting[id]!.text === waiting[first.id]!.text
            ) {
              calls.push(id);
            }
          }

          planned.push(calls.map((id) => waiting[id]!.id));
          return { calls };
        }),
    });

    const Label = Fn.make("Label", {
      input: Requests.schema,
      output: Schema.String,
      batch: { maxSize, maxWait: 0, key: ["text"] },
      run: (inputs) =>
        Effect.map(Execution, ({ physicalCallId, attempts }) => {
          started.push(inputs.map((i) => i.id));
          physical.add(physicalCallId);

          for (const item of attempts) {
            expect(item.attempt).toBe(1);
            logical.add(item.logicalCallId);
          }

          return inputs.map((i) => Result.succeed(`${i.id}:${i.text}`));
        }),
    });

    const pipeline = Pipeline.make("Grouped", {
      inboxes: [Requests],
      functions: [Label],
      outboxes: [],
    });

    const query = Query.from(Requests).select((r) => ({ label: Label.call(r) }));
    return Effect.gen(function* () {
      const service = yield* pipeline;

      yield* service.evaluate(Requests.insert(inputs));

      const rows = yield* service.evaluate(query);
      expect(rows).toEqual(inputs.map((i) => ({ label: `${i.id}:${i.text}` })));
      // Slots run concurrently, so calls can start in another order than the scheduler chose.
      const inAnyOrder = (groups: string[][]) => groups.map((ids) => ids.join()).toSorted();
      expect(inAnyOrder(started)).toEqual(inAnyOrder(planned));
      expect(physical.size).toBe(planned.length);
      expect(logical.size).toBe(inputs.length);
    }).pipe(
      Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide([Sql, Scattered]))),
    );
  },
  // The timeout covers all 20 pipeline startups and up to 24 calls in each.
  15_000,
);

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
          return inputs.map((i) => Result.succeed(i.id.toUpperCase()));
        }),
    });

    const query = Query.from(Requests).select((r) => ({ id: r.id, label: Label.call(r) }));

    const Labeled = View.make("Labeled", { query });

    const pipeline = Pipeline.make("Labels", {
      inboxes: [Requests],
      functions: [Label],
      views: [Labeled],
      outboxes: [],
    });

    return Effect.gen(function* () {
      const service = yield* pipeline;

      yield* service.evaluate(Requests.insert([a, a, b, { id: "c", text: "other" }]));

      expect(batches).toEqual([["a", "b"], ["c"]]);
      const snapshot = yield* service.snapshot(Labeled);

      expect(snapshot.rows).toEqual([
        { id: "a", label: "A" },
        { id: "a", label: "A" },
        { id: "b", label: "B" },
        { id: "c", label: "C" },
      ]);
    }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));
  },
);

it.effect("FIFO waves retry the failed inputs of a mixed batch together", () => {
  const batches: string[][] = [];

  const score = Fn.make("Score", {
    input: Schema.String,
    output: Schema.Int,
    error: Schema.String,
    retry: { maxAttempts: 2 },
    batch: { maxSize: 3, maxWait: 0 },
    run: (inputs) =>
      Effect.sync(() => {
        batches.push([...inputs]);
        return inputs.map((text) =>
          text === "bad" || (text === "slow" && batches.length === 1)
            ? Result.fail("busy")
            : Result.succeed(text.length),
        );
      }),
  });

  const query = Query.from(Requests).select((r) => ({ size: score.call(r.text) }));

  const pipeline = Pipeline.make("Mixed", {
    inboxes: [Requests],
    functions: [score],
    views: [View.make("Sizes", { query })],
    outboxes: [],
  });

  return Effect.gen(function* () {
    const service = yield* pipeline;

    yield* service.evaluate(
      Requests.insert([
        a,
        { ...b, text: "slow" },
        { id: "c", text: "bad" },
        { id: "d", text: "bad" },
      ]),
    );

    expect(batches).toEqual([
      ["hello", "slow", "bad"],
      ["slow", "bad"],
    ]);
  }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));
});

it.effect("a pipeline without handlers maintains views and answers queries", () => {
  const Orders = Inbox.make("Orders", { schema: Schema.Struct({ amount: Schema.Int }) });
  const large = Query.from(Orders).where((o) => gt(o.amount, 10));
  const Large = View.make("Large", { query: large.select((o) => o) });
  const pipeline = Pipeline.make("Orders", { inboxes: [Orders], views: [Large] });

  return Effect.gen(function* () {
    const orders = yield* pipeline;
    const batch = Orders.insert([{ amount: 5 }, { amount: 20 }]);
    yield* orders.evaluate(batch);
    const { rows } = yield* orders.snapshot(Large);
    expect(rows).toEqual([{ amount: 20 }]);
    const all = yield* orders.evaluate(Query.from(Orders).select((o) => o));
    expect(all).toHaveLength(2);
  }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));
});

it.effect("non-finite inputs fail as EngineError without consuming the record key", () => {
  const Raw = Inbox.make("Raw", {
    schema: Schema.Struct({ value: Schema.Unknown }),
    key: () => "same",
  });

  const pipeline = Pipeline.make("Numbers", { inboxes: [Raw], functions: [], outboxes: [] });

  const Live = LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql));

  return Effect.gen(function* () {
    const engine = yield* pipeline;

    for (const value of [NaN, Infinity, -Infinity]) {
      const failed = yield* Effect.flip(engine.evaluate(Raw.insert([{ value }])));

      expect(failed.cause).toBeInstanceOf(TypeError);
    }

    yield* engine.evaluate(Raw.insert([{ value: 1 }]));
    const rows = yield* engine.evaluate(Query.from(Raw).select((row) => row));
    expect(rows).toEqual([{ value: 1 }]);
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

    const Live = LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql));

    return Effect.gen(function* () {
      const engine = yield* pipeline;
      const x = row(3, "x");
      const y = row(3, "y");
      const z = row(5, "z");

      yield* engine.evaluate(Events.insert([row(3, "other", "b")]));

      for (const delta of [
        [z, x, y],
        [x, y, z],
      ]) {
        const failed = yield* Effect.flip(engine.evaluate(Events.insert(delta)));

        expect(failed.cause).toMatchObject({ message: "latestBy needs a unique order" });
      }

      yield* engine.evaluate(Events.insert([x, z]));
    }).pipe(Effect.provide(Live));
  },
);

it.effect("a malformed batch reply fails processing without retrying the handler", () => {
  let calls = 0;

  const score = Fn.make("Score", {
    input: Schema.String,
    output: Schema.Int,
    retry: { maxAttempts: 3 },
    batch: { maxSize: 2, maxWait: 0 },
    run: () =>
      Effect.sync(() => {
        calls++;
        return [Result.succeed(1)];
      }),
  });

  const query = Query.from(Requests).select((r) => ({ size: score.call(r.text) }));

  const pipeline = Pipeline.make("RejectedBatch", {
    inboxes: [Requests],
    functions: [score],
    views: [View.make("Scores", { query })],
    outboxes: [],
  });

  return Effect.gen(function* () {
    const service = yield* pipeline;

    const evaluation = yield* service.evaluate(Requests.insert([a, { ...b, text: "other" }]), {
      wait: false,
    });

    const failure = yield* Effect.flip(evaluation);

    expect(failure).toMatchObject({ _tag: "EngineError", cause: { reason: "WrongResultCount" } });

    const history = yield* service.evaluate(
      Query.from(score.logicalCalls).select((c) => ({ status: c.status })),
    );

    const status = { _tag: "Stopped", reason: expect.stringContaining("WrongResultCount") };
    expect(history).toEqual([{ status }, { status }]);
    const queryFailure = yield* Effect.flip(service.evaluate(query));
    expect(queryFailure).toEqual(failure);
    expect(calls).toBe(1);
  }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));
});

it.effect("a child without a known result leaves its waiting parent indeterminate too", () => {
  const Read = Fn.make("Read", {
    input: Schema.String,
    output: Schema.String,
    run: () => Effect.interrupt,
  });

  const Extract = Fn.make("Extract", {
    input: Schema.String,
    output: Schema.String,
    retry: { maxAttempts: 3 },
    run: (text) => Read(text),
  });

  const pipeline = Pipeline.make("LostChild", {
    inboxes: [Requests],
    functions: [Read, Extract],
    views: [
      View.make("Extracted", {
        query: Query.from(Requests).select((r) => ({ text: Extract.call(r.text) })),
      }),
    ],
    outboxes: [],
  });

  return Effect.gen(function* () {
    const service = yield* pipeline;
    yield* service.evaluate(Requests.insert([a]));

    for (const fn of [Read, Extract]) {
      const calls = yield* service.evaluate(
        Query.from(fn.logicalCalls).select((c) => ({ status: c.status })),
      );

      expect(calls).toEqual([{ status: { _tag: "Indeterminate" } }]);
    }
  }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));
});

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

    const Scores = View.make("Scores", { query });

    const pipeline = Pipeline.make("Scoring", {
      inboxes: [Requests],
      functions: [Score],
      views: [Scores],
      outboxes: [],
    });

    const Live = LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql));

    return Effect.gen(function* () {
      const engine = yield* pipeline;

      yield* engine.evaluate(Requests.insert([{ ...b, text: "skip" }]));

      yield* engine.evaluate(Requests.insert([a]));
      yield* engine.evaluate(Requests.insert([a]));

      yield* engine.evaluate(Requests.insert([{ ...a, text: "pass" }]));

      expect(calls).toEqual(["hello", "pass"]);
      const snapshot = yield* engine.snapshot(Scores);
      expect(snapshot.rows).toEqual([{ text: "pass" }]);
    }).pipe(Effect.provide(Live));
  },
);
