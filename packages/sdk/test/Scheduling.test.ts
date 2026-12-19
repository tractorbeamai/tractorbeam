import { expect, it } from "@effect/vitest";
import { Fn, Resource, Scheduler } from "@tractorbeam/sdk";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

it("Fn defaults to retaining outcomes and accepts an explicit opt-out", () => {
  const schemas = { input: Schema.String, output: Schema.String };
  expect(Fn.make("Shared", schemas).memo).toBe(true);
  expect(Fn.make("ActiveOnly", { ...schemas, memo: false }).memo).toBe(false);
});

it.effect("the scheduler rejects invalid selections before dispatch", () =>
  Effect.gen(function* () {
    for (const calls of [[0, 0], [0, 1], [0, 2, 3], [4], []] as const) {
      const run = Scheduler.schedule(
        { select: () => Effect.succeed({ calls } as Scheduler.PhysicalCall) },
        [2, 1, 4, 6].map((n) => ({ parity: n % 2 })),
        { maxSize: 2, key: ["parity"] },
      );

      const exit = yield* Effect.exit(run);
      expect(Exit.isFailure(exit)).toBe(true);
    }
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
