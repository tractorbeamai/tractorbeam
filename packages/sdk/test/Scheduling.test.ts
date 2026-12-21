import { expect, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import * as Resource from "../src/internal/resource.ts";
import * as Scheduler from "../src/internal/scheduler.ts";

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

it.effect("earlier preferences dominate later ones, then FIFO breaks ties", () =>
  Effect.gen(function* () {
    const scores = [
      [1, 100],
      [2, 0],
      [2, 1],
      [2, 1],
    ];

    const selected = yield* Scheduler.fifo.select({
      pending: scores.map((_, id) => ({ id, wave: 0, maxSize: 1 })),
      now: 0,
      evaluate: ({ calls }) => ({ status: "ready", scores: scores[calls[0]]! }),
    });

    expect(selected?.calls).toEqual([2]);
  }),
);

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

it.prop(
  "permanent vetoes dominate waits, and all time bounds must elapse",
  {
    decisions: Schema.Array(
      Schema.Struct({
        fits: Schema.optionalKey(Schema.Boolean),
        eligible: Schema.optionalKey(Schema.Boolean),
        readyAt: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))),
        score: Schema.optionalKey(Schema.Int),
      }),
    ),
    now: between(0, 3),
  },
  ({ decisions, now }) => {
    const result = Resource.combine(decisions, now);
    const deadline = Math.max(...decisions.map((d) => d.readyAt ?? 0));

    if (decisions.some((d) => d.fits === false)) {
      expect(result).toEqual({ status: "impossible" });
    } else if (deadline > now) {
      expect(result).toEqual({ status: "waiting", recheckAt: deadline });
    } else if (decisions.some((d) => d.eligible === false)) {
      expect(result).toEqual({ status: "waiting" });
    } else {
      expect(result).toEqual({ status: "ready", scores: decisions.flatMap((d) => d.score ?? []) });
    }
  },
);
