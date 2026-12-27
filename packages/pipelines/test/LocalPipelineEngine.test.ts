import { expect, it } from "@effect/vitest";
import {
  LocalPipelineEngine,
  Fn,
  Inbox,
  Pipeline,
  Query,
  View,
  and,
  eq,
  gt,
} from "@tractorbeam/pipelines";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { Sql } from "./sqlite.ts";

const Requests = Inbox.make("Requests", {
  schema: Schema.Struct({ id: Schema.String, text: Schema.String }),
});

const a = { id: "a", text: "hello" };
const b = { id: "b", text: "hello" };

it.effect("inbox positions never overwrite user columns", () => {
  const rows = [{ tb_since: 97, tb__index: 52, tb___key: "mine" }] as const;
  const events = Inbox.make("Events", { initial: rows, key: (row) => row.tb___key });
  const pipeline = Pipeline.make("Positions", { inboxes: [events] });

  return Effect.gen(function* () {
    const service = yield* pipeline;
    const stored = yield* service.evaluate(Query.from(events).select((r) => r));
    expect(stored).toEqual(rows);
  }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));
});

it.effect("an inline inbox infers a nullable number even when the first value is null", () => {
  const readings = Inbox.make("Readings", { initial: [{ n: null }, { n: 8 }] });
  const pipeline = Pipeline.make("Meter", { inboxes: [readings] });

  return Effect.gen(function* () {
    const service = yield* pipeline;
    const rows = yield* service.evaluate(Query.from(readings).select((r) => r));
    expect(rows).toEqual([{ n: null }, { n: 8 }]);
  }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));
});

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
      yield* service.snapshot(texts).pipe(Effect.repeat({ until: (s) => s.length === 2 }));
      const wait = yield* Effect.forkChild(first, { startImmediately: true });
      expect(wait.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(release, undefined);
      yield* first;
      const snapshot = yield* service.snapshot(embeddings);
      expect(snapshot).toHaveLength(2);
      expect(calls).toBe(1);
    }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));
  },
);

it.effect.each([
  { key: ["text"] as const, expected: [["a", "b"], ["c"], ["d"]] },
  { key: undefined, expected: [["a", "b", "c"], ["d"]] },
])(
  "FIFO batches adjacent distinct inputs and restores duplicates (key: $key)",
  ({ key, expected }) => {
    const batches: string[][] = [];

    const Label = Fn.make("Label", {
      input: Requests.schema,
      output: Schema.String,
      batch: { maxSize: 3, maxWait: 0, ...(key && { key }) },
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

      yield* service.evaluate(
        Requests.insert([a, a, b, { id: "c", text: "other" }, { ...a, id: "d" }]),
      );

      expect(batches.toSorted()).toEqual(expected);
      const snapshot = yield* service.snapshot(Labeled);

      expect(snapshot).toEqual([
        { id: "a", label: "A" },
        { id: "a", label: "A" },
        { id: "b", label: "B" },
        { id: "c", label: "C" },
        { id: "d", label: "D" },
      ]);
    }).pipe(
      Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))),
      Pipeline.withReport,
      Effect.map(({ report }) =>
        expect(report).toMatchObject({ physicalCallsStarted: expected.length, membersStarted: 4 }),
      ),
    );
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
  "distinctOn rejects duplicate orders even below the maximum, independent of arrival order",
  () => {
    const Events = Inbox.make("Events", {
      schema: Schema.Struct({ id: Schema.String, at: Schema.Int }),
    });

    const Latest = View.make("Latest", {
      query: Query.from(Events)
        .distinctOn(
          (r) => r.id,
          (r) => [Query.desc(r.at)],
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
      const x = { id: "a", at: 3 };
      const z = { id: "a", at: 5 };

      yield* engine.evaluate(Events.insert([{ id: "b", at: 3 }]));

      for (const delta of [
        [z, x, x],
        [x, x, z],
      ]) {
        const failed = yield* Effect.flip(engine.evaluate(Events.insert(delta)));

        expect(failed.cause).toBeInstanceOf(RangeError);
      }

      yield* engine.evaluate(Events.insert([x, z]));
      const snapshot = yield* engine.snapshot(Latest);
      expect(snapshot).toEqual(expect.arrayContaining([{ id: "a" }, { id: "b" }]));
    }).pipe(Effect.provide(Live));
  },
);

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
  }).pipe(
    Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))),
    Pipeline.withReport,
    Effect.map(({ report }) =>
      expect(report).toMatchObject({
        membersWithoutReply: 1,
        suspendedReplies: 1,
        retryMembersStarted: 0,
        functions: [
          { functionId: "Extract", suspendedReplies: 1, membersWithoutReply: 0 },
          { functionId: "Read", suspendedReplies: 0, membersWithoutReply: 1 },
        ],
      }),
    ),
  );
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
      expect(snapshot).toEqual([{ text: "pass" }]);
    }).pipe(Effect.provide(Live));
  },
);
