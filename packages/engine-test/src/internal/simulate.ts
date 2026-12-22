import { effectRuntime, type SchedStrategy, SplitMix64 } from "@anomaly/tear/host/effect";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import type * as Scope from "effect/Scope";

// Runs a simulation on tear's Effect runtime. At every yield it picks the next
// fiber from `seed` with `strategy`, and fibers yield every 16 operations. When
// every fiber waits, time jumps to the next timer, so the simulation passes
// time with `Effect.sleep` and never has to guess how long the engine needs.
// UUIDs, `Date.now` and `Math.random` come from the seed too.
export function simulate(seed: number, strategy: SchedStrategy) {
  return <E>(simulation: Effect.Effect<void, E, Scope.Scope>) =>
    Effect.gen(function* () {
      const rt = yield* Effect.acquireRelease(
        Effect.sync(() => effectRuntime({ strategy, seedWallClockAndCrypto: true })),
        (runtime) => Effect.sync(() => runtime.teardown()),
      );

      rt.attachTrial({ trialSeed: BigInt(seed) });
      const picker = rt.schedController().createExplorationStepPicker(new SplitMix64(BigInt(seed)));
      let exit: Exit.Exit<void, E> | undefined;

      void rt
        .runEffect(simulation.pipe(Effect.scoped, Effect.exit, Effect.provide(rt.layer)))
        .then((result) => {
          exit = result;
        });

      // The simulation's fiber sets `exit` from a callback.
      for (;;) {
        if (exit !== undefined) {
          return yield* exit;
        }

        const next = rt.nextTimerNs();

        if (rt.pendingWork().runnableTasks > 0) {
          yield* Effect.promise(() => rt.settleStep(picker));
        } else if (next !== null) {
          yield* Effect.promise(() => rt.drain(next));
        } else {
          // A fiber waiting on a promise resumes once microtasks run.
          yield* Effect.promise(() => rt.settleStep(picker));

          if (exit === undefined && rt.pendingWork().runnableTasks === 0) {
            return yield* Effect.die(
              new Error("Every fiber waits on something that never happens"),
            );
          }
        }
      }
    });
}
