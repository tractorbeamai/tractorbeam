/** @stability unstable */
import type * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";

import type { Handler } from "../Fn.ts";
import { executeBatch, project } from "../internal/procedure.ts";

// Local ids are positions within a single finite queue. The application graph owns demand.
// Tractorbeam derives candidates by excluding terminal outcomes and active claims.
// Two consumers sharing a key still need one result when one withdraws.
// At zero, withdraw pending work. A late result cannot recreate demand.
// TODO: Define cancellation of running work separately from retracting its last consumer.
export type Computation = {
  readonly id: number;
  readonly maxSize: number;
  readonly wave: number;
  readonly batchKey?: readonly unknown[] | undefined;
};

// Each selection describes one physical dispatch. A retry can regroup computations.
// TODO: Charge an attempt per computation
// and start its timeout only on worker start. Batch formation, quota waits, reservations
// and placement all remain Queued. A failed placement consumes no function retry.
export type PhysicalCall = { readonly calls: Arr.NonEmptyReadonlyArray<number> };

// A policy needs the collection to compare tenants, pack batches and reuse warm prefixes.
// A distributed scheduler should read indexed
// relations at one logical time rather than shipping a complete queue to every solver.
export type State = {
  readonly pending: readonly Computation[];
  readonly now: number;
  readonly evaluate: (call: PhysicalCall) => {
    readonly eligible: boolean;
    readonly oversized: boolean;
    readonly preference: number;
  };
};

// The application graph says which results are needed. The execution graph chooses
// physical work. Both can lower to DBSP operators. Only the engine commits work: it
// must recheck live demand, batch compatibility, unique claims and all hard constraints.
// Outside-TI: delay every input including clock observations. Feed committed reservations
// back at the next logical time. Otherwise a selection can consume the last slot, retract
// itself, free the slot and repeat. Withdrawal never undoes a committed execution.
// TODO: Explore user-defined relational operators with indexed partition state and
// change batches for solvers that consume and retract many rows, beyond scalar Fn and batching.
// One free worker slot per selection. Undefined waits for new facts or a resource deadline.
export type Policy = { readonly select: (state: State) => Effect.Effect<PhysicalCall | undefined> };

function compatible(first: Computation, next: Computation) {
  return first.wave === next.wave && Equal.equals(first.batchKey, next.batchKey);
}

export function validate(pending: ReadonlyMap<number, Computation>, { calls }: PhysicalCall) {
  const first = pending.get(calls[0]);

  if (
    !first ||
    calls.length > first.maxSize ||
    new Set(calls).size !== calls.length ||
    calls.some((id) => !pending.has(id) || !compatible(first, pending.get(id)!))
  ) {
    throw new Error("Invalid physical call");
  }
}

// Strict FIFO stops at the first incompatible key. This finite queue is already closed,
// so flush a partial batch immediately. TODO: Bound waiting by maxWait on live streams.
// Compare FIFO against tenant fairness, prefix affinity and heterogeneous GPU placement.
// A solver may shrink a proposed batch to fit quota before admission without changing
// logical results. Avoid enumerating every possible subset of pending calls.
/** @stability unstable */
export const fifo: Policy = {
  select: ({ pending, evaluate }) =>
    Effect.sync(() => {
      let best: PhysicalCall | undefined;
      let high = -Infinity;

      for (let i = 0; i < pending.length;) {
        const first = pending[i]!;
        const calls: [number, ...number[]] = [first.id];

        while (
          calls.length < first.maxSize &&
          pending[i + calls.length] &&
          compatible(first, pending[i + calls.length]!)
        ) {
          calls.push(pending[i + calls.length]!.id);
        }

        let facts = evaluate({ calls });

        while (facts.oversized && calls.length > 1) {
          calls.length = Math.floor(calls.length / 2);
          facts = evaluate({ calls });
        }

        if (facts.eligible && facts.preference > high) {
          high = facts.preference;
          best = { calls };
        }

        i += calls.length;
      }

      return best;
    }),
};

/** @stability unstable */
export const Scheduler = Context.Reference<Policy>("tractorbeam/Scheduler", {
  defaultValue: () => fifo,
});

// One finite wave of distinct misses for a single procedure. The worker sees
// only admitted assignments. Its protocol also validates remote assignments.
export function schedule(
  scheduler: Policy,
  inputs: readonly unknown[],
  batch?: { maxSize: number; key?: readonly string[] },
) {
  return Effect.gen(function* () {
    const maxSize = batch?.maxSize ?? 1;

    if (!Number.isSafeInteger(maxSize) || maxSize < 1) {
      return yield* Effect.die("Invalid batch size");
    }

    const pending = new Map(
      inputs.map((input, id) => [
        id,
        { id, wave: 0, maxSize, batchKey: batch?.key && project(input, batch.key) },
      ]),
    );

    const batches: PhysicalCall[] = [];
    const now = yield* Clock.currentTimeMillis;

    while (pending.size) {
      const selected = yield* scheduler.select({
        now,
        pending: Array.from(pending.values()),
        evaluate: () => ({ eligible: true, oversized: false, preference: 0 }),
      });

      if (!selected) {
        return yield* Effect.die("Closed wave cannot wait for new facts");
      }

      validate(pending, selected);
      batches.push(selected);

      for (const id of selected.calls) {
        pending.delete(id);
      }
    }

    return batches;
  });
}

export function execute<I, O, E>(handler: Handler<I, O, E>, inputs: readonly NoInfer<I>[]) {
  return Effect.gen(function* () {
    const scheduler = yield* Scheduler;

    if (handler.resources?.length) {
      return yield* Effect.die("Resource admission requires an assignment queue");
    }

    const batches = yield* schedule(scheduler, inputs, handler.batch);
    const results: O[] = [];

    for (const { calls: ids } of batches) {
      const outputs = yield* executeBatch(handler, {
        physicalCallId: SecureRandom.uuidV4Unsafe(),
        logicalCallIds: [
          SecureRandom.uuidV4Unsafe(),
          ...ids.slice(1).map(() => SecureRandom.uuidV4Unsafe()),
        ],
        attempt: 1,
        inputs: [inputs[ids[0]]!, ...ids.slice(1).map((id) => inputs[id]!)],
      }).pipe(Effect.orDie, Effect.flatMap(Effect.fromResult));

      for (const [index, id] of ids.entries()) {
        results[id] = outputs[index]!;
      }
    }

    return results;
  });
}
