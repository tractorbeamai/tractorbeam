import { expect, it } from "@effect/vitest";
import { Execution, Fn } from "@tractorbeam/sdk";
import { Scheduler } from "@tractorbeam/sdk/scheduling";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { Inference, InferenceLive } from "../../../examples/Scheduling.ts";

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
      propose: ({ pending }) =>
        Effect.succeed({ calls: [Array.from(pending).at(-1)!.id] as const }),
    });

    const run = Scheduler.execute(handler, [3, 7, 5]);
    const results = yield* Effect.provide(run, Reverse);
    expect(results).toEqual([6, 14, 10]);
    expect(started).toEqual([5, 7, 3]);
    yield* run;
    expect(started.slice(3)).toEqual([3, 7, 5]);
  }),
);

it.effect("invalid scheduler proposals never start a handler", () =>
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
          propose: () => Effect.succeed({ calls } as Scheduler.PhysicalCall),
        }),
      );

      const exit = yield* Effect.exit(run);
      expect(Exit.isFailure(exit)).toBe(true);
    }

    expect(starts).toBe(0);
  }),
);

it.effect("a physical batch costs one slot and the sum of its logical token demands", () =>
  Effect.gen(function* () {
    const policy = yield* Inference.pipe(Effect.provide(InferenceLive));
    const call = { calls: [0, 1], demands: [{ tokens: 41 }, { tokens: 8 }] } as const;

    const rows = policy({
      proposals: [call],
      occupied: 7,
      now: 30_000,
      consumption: [
        { at: 30_000, demands: [{ tokens: 20_000 }] },
        { at: 0, demands: [{ tokens: 80_000 }] },
      ],
    });

    expect(rows).toEqual([
      { available: 1, charges: [{ call, amount: 1 }] },
      { available: 50_000, maximum: 100_000, charges: [{ call, amount: 49 }] },
    ]);
  }),
);
