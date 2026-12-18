import { expect, it } from "@effect/vitest";
import { Execution, Fn, Resource, Scheduler } from "@tractorbeam/sdk";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

it("Fn defaults to retaining outcomes and accepts an explicit opt-out", () => {
  const schemas = { input: Schema.String, output: Schema.String };
  expect(Fn.make("Shared", schemas).memo).toBe(true);
  expect(Fn.make("ActiveOnly", { ...schemas, memo: false }).memo).toBe(false);
});

it.effect("FIFO batches only adjacent compatible inputs and flushes a partial batch", () =>
  Effect.gen(function* () {
    const batches: (readonly string[])[] = [];

    const handler = {
      batch: {
        maxSize: 2,
        maxWait: "100 millis" as const,
        key: ["prefix"] as const,
      },
      run: (rows: readonly { prefix: string; text: string }[]) =>
        Effect.sync(() => {
          const texts = rows.map((row) => row.text);
          batches.push(texts);
          return texts;
        }),
    };

    const inputs = ["a1", "a2", "a3", "b1", "a4"];

    const results = yield* Scheduler.execute(
      handler,
      inputs.map((text) => ({ text, prefix: text.charAt(0) })),
    );

    expect(results).toEqual(inputs);
    expect(batches).toEqual([["a1", "a2"], ["a3"], ["b1"], ["a4"]]);
  }),
);

it.effect("each scheduled batch shares one execution context across its inputs", () => {
  const Identify = Fn.make("Identify", {
    input: Schema.String,
    output: Schema.String,
    batch: { maxSize: 2, maxWait: "100 millis" },
    run: (inputs) =>
      Effect.map(Execution, ({ physicalCallId, logicalCallIds, attempt }) => {
        expect(attempt).toBe(1);
        expect(new Set(logicalCallIds).size).toBe(inputs.length);
        return inputs.map(() => physicalCallId);
      }),
  });

  return Effect.gen(function* () {
    const handler = yield* Identify;
    const [a, b, c] = yield* Scheduler.execute(handler, ["a", "b", "c"]);
    expect(a).toBe(b);
    expect(c).not.toBe(a);
  }).pipe(Effect.provide(Identify.Live));
});

it.effect("a scheduler layer can reorder execution without reordering results", () =>
  Effect.gen(function* () {
    const started: number[] = [];

    const handler = {
      run: (n: number) =>
        Effect.sync(() => {
          started.push(n);
          return n * 2;
        }),
    };

    const Reverse = Layer.succeed(Scheduler.Scheduler, {
      select: ({ pending }) => Effect.succeed({ calls: [Array.from(pending).at(-1)!.id] as const }),
    });

    const run = Scheduler.execute(handler, [3, 7, 5]);
    const results = yield* Effect.provide(run, Reverse);
    expect(results).toEqual([6, 14, 10]);
    expect(started).toEqual([5, 7, 3]);
    yield* run;
    expect(started.slice(3)).toEqual([3, 7, 5]);
  }),
);

it.effect("invalid scheduler selections never start a handler", () =>
  Effect.gen(function* () {
    let starts = 0;

    const handler = {
      batch: { maxSize: 2, maxWait: "100 millis" as const, key: ["parity"] as const },
      run: (values: readonly { parity: number }[]) => {
        starts++;
        return Effect.succeed(values);
      },
    };

    for (const calls of [[0, 0], [0, 1], [0, 2, 3], [4], []] as const) {
      const run = Scheduler.execute(
        handler,
        [2, 1, 4, 6].map((n) => ({ parity: n % 2 })),
      ).pipe(
        Effect.provideService(Scheduler.Scheduler, {
          select: () => Effect.succeed({ calls } as Scheduler.PhysicalCall),
        }),
      );

      const exit = yield* Effect.exit(run);
      expect(Exit.isFailure(exit)).toBe(true);
    }

    expect(starts).toBe(0);
  }),
);

it("composed policies keep the earliest future wakeup and permanent vetoes", () => {
  const state: Resource.State<number> = { now: 10, demands: [1], read: () => [] };

  const blocked = Resource.all(
    () => ({ status: "waiting", recheckAt: 35 }),
    () => ({ status: "waiting", recheckAt: 11 }),
    () => ({ status: "waiting", recheckAt: 9 }),
  );

  expect(blocked(state)).toEqual({ status: "waiting", recheckAt: 11 });

  expect(Resource.all(blocked, () => ({ status: "impossible" }))(state)).toEqual({
    status: "impossible",
  });
});

const between = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));

// Few batch keys and small sizes make adjacent compatible runs and full batches common.
const queue = {
  keys: Arbitrary.array(between(0, 2), { maxLength: 24 }),
  maxSize: between(1, 5),
};

it.effect.prop(
  "FIFO packs each maximal run of adjacent compatible inputs in queue order",
  { ...queue, keyed: Schema.Boolean },
  ({ keys, maxSize, keyed }) =>
    Effect.gen(function* () {
      const expected: number[][] = [];

      for (const [id, k] of keys.entries()) {
        const last = expected.at(-1);

        if (last && last.length < maxSize && (!keyed || keys[last[0]!] === k)) {
          last.push(id);
        } else {
          expected.push([id]);
        }
      }

      const batches = yield* Scheduler.schedule(
        Scheduler.fifo,
        keys.map((k) => ({ k })),
        { maxSize, ...(keyed && { key: ["k"] }) },
      );

      expect(batches.map(({ calls }) => calls)).toEqual(expected);
    }),
);

it.effect.prop(
  "any valid grouping runs each input once and returns its result at its own position",
  { ...queue, choices: Arbitrary.array(between(0, 1000), { minLength: 1, maxLength: 16 }) },
  ({ keys, maxSize, choices }) =>
    Effect.gen(function* () {
      let turn = 0;
      const choose = (n: number) => choices[turn++ % choices.length]! % n;
      const started: number[] = [];

      // Picks any first entry, then compatible peers in either queue direction.
      const scattered: Scheduler.Policy = {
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

            return { calls };
          }),
      };

      const inputs = keys.map((k, position) => ({ k, position }));

      const results = yield* Scheduler.execute(
        {
          batch: { maxSize, maxWait: "100 millis" as const, key: ["k"] as const },
          run: (rows: readonly (typeof inputs)[number][]) =>
            Effect.sync(() => {
              started.push(...rows.map((row) => row.position));
              return rows.map((row) => `${row.position}:${row.k}`);
            }),
        },
        inputs,
      ).pipe(Effect.provideService(Scheduler.Scheduler, scattered));

      expect(results).toEqual(inputs.map((row) => `${row.position}:${row.k}`));
      expect(started.toSorted((a, b) => a - b)).toEqual(inputs.map((row) => row.position));
    }),
);

// Integer preferences keep sums exact, so any grouping must agree with the model.
// A narrow clock makes deadlines equal to `now` common. A negative `at` omits the field.
const evaluation = Arbitrary.all({
  status: Arbitrary.schema(Schema.Literals(["ready", "waiting", "impossible"])),
  at: between(-1, 3),
  preference: between(-9, 9),
}).pipe(
  Arbitrary.map(({ status, at, preference }): Resource.Evaluation => {
    if (status === "impossible" || at < 0) {
      return { status };
    }

    return status === "ready" ? { status, preference } : { status, recheckAt: at };
  }),
);

function compose(evaluations: readonly Resource.Evaluation[], now: number) {
  if (evaluations.some((e) => e.status === "impossible")) {
    return { status: "impossible" };
  }

  if (evaluations.some((e) => e.status === "waiting")) {
    const deadlines = evaluations.flatMap((e) =>
      e.status === "waiting" && e.recheckAt !== undefined && e.recheckAt > now ? [e.recheckAt] : [],
    );

    return { status: "waiting", ...(deadlines.length && { recheckAt: Math.min(...deadlines) }) };
  }

  return {
    status: "ready",
    preference: evaluations.reduce(
      (total, e) => total + (e.status === "ready" ? (e.preference ?? 0) : 0),
      0,
    ),
  };
}

it.prop(
  "composed policies agree with the documented rule however they are nested",
  {
    evaluations: Arbitrary.array(evaluation, { maxLength: 8 }),
    now: between(0, 3),
    split: between(0, 8),
  },
  ({ evaluations, now, split }) => {
    const policies = evaluations.map(
      (e): Resource.Policy<number> =>
        () =>
          e,
    );

    const state: Resource.State<number> = { now, demands: [1], read: () => [] };

    const nested = Resource.all(
      Resource.all(...policies.slice(0, split)),
      Resource.all(...policies.slice(split)),
    );

    const expected = compose(evaluations, now);

    expect(Resource.all(...policies)(state)).toEqual(expected);
    expect(Resource.all(...policies.toReversed())(state)).toEqual(expected);
    expect(nested(state)).toEqual(expected);
  },
);
