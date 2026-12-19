import { expect, it } from "@effect/vitest";
import { layerMemory } from "@tractorbeam/engine";
import { PipelineEngineTest } from "@tractorbeam/engine-test";
import {
  Execution,
  Fn,
  Inbox,
  Pipeline,
  Query,
  Scheduler,
  View,
  and,
  eq,
  gt,
} from "@tractorbeam/sdk";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

PipelineEngineTest.suite("memory", layerMemory);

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
    const planned: string[][] = [];
    const started: string[][] = [];
    const physical = new Set<string>();
    const logical = new Set<string>();

    const Scattered = Layer.succeed(Scheduler.Scheduler, {
      select: ({ pending }) =>
        Effect.sync(() => {
          const first = pending[choose(pending.length)]!;
          const size = 1 + choose(first.maxSize);
          const peers = choose(2) ? pending.toReversed() : pending;
          const calls: [number, ...number[]] = [first.id];

          for (const { id } of peers) {
            if (calls.length < size && id !== first.id && keys[id] === keys[first.id]) {
              calls.push(id);
            }
          }

          planned.push(calls.map(String));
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

    const inputs = keys.map((text, id) => ({ text, id: String(id) }));
    const query = Query.from(Requests).select((r) => ({ label: Label.call(r) }));
    return Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.append(Requests, "inputs", inputs);
      const rows = yield* service.collect(query);
      expect(rows).toEqual(inputs.map((i) => ({ label: `${i.id}:${i.text}` })));
      expect(started).toEqual(planned);
      expect(physical.size).toBe(planned.length);
      expect(logical.size).toBe(inputs.length);
    }).pipe(Effect.provide(layerMemory(pipeline).pipe(Layer.provide(Scattered))));
  },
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

    yield* service.append(Requests, "1", [
      a,
      { ...b, text: "slow" },
      { id: "c", text: "bad" },
      { id: "d", text: "bad" },
    ]);

    expect(batches).toEqual([
      ["hello", "slow", "bad"],
      ["slow", "bad"],
    ]);
  }).pipe(Effect.provide(layerMemory(pipeline)));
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

it.effect("a malformed batch reply fails the append without retrying the handler", () => {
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

    const failure = yield* service
      .append(Requests, "1", [a, { ...b, text: "other" }])
      .pipe(Effect.flip);

    expect(failure).toMatchObject({ _tag: "EngineError", cause: { reason: "WrongResultCount" } });
    expect(calls).toBe(1);
  }).pipe(Effect.provide(layerMemory(pipeline)));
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
