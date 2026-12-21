import type * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Order from "effect/Order";

import type * as Resource from "./resource.ts";
import { project } from "./value.ts";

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
// Only authorization consumes an attempt and starts its timeout. Selecting a batch is free.
export type PhysicalCall = { readonly calls: Arr.NonEmptyReadonlyArray<number> };

// A policy needs the collection to compare tenants, pack batches and reuse warm prefixes.
// A distributed scheduler should read indexed
// relations at one logical time rather than shipping a complete queue to every solver.
export type State = {
  readonly pending: readonly Computation[];
  readonly now: number;
  // Every resource's verdict on one proposed batch, combined as Resource.combine does.
  readonly evaluate: (call: PhysicalCall) => Resource.Evaluation;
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

const compareScores = Order.Array(Order.Number);

// Strict FIFO stops at the first incompatible key. This finite queue is already closed,
// so flush a partial batch immediately. TODO: Bound waiting by maxWait on live streams.
// Compare FIFO against tenant fairness, prefix affinity and heterogeneous GPU placement.
// A solver may shrink a proposed batch to fit quota before admission without changing
// logical results. Avoid enumerating every possible subset of pending calls.
export const fifo: Policy = {
  select: ({ pending, evaluate }) =>
    Effect.sync(() => {
      let best: PhysicalCall | undefined;
      let high: readonly number[] | undefined;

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

        let evaluation = evaluate({ calls });

        while (evaluation.status === "impossible" && calls.length > 1) {
          calls.length = Math.floor(calls.length / 2);
          evaluation = evaluate({ calls });
        }

        if (
          evaluation.status === "ready" &&
          (!high || compareScores(evaluation.scores ?? [], high) > 0)
        ) {
          high = evaluation.scores ?? [];
          best = { calls };
        }

        i += calls.length;
      }

      return best;
    }),
};

export const Scheduler = Context.Reference<Policy>("@tractorbeam/sdk/Scheduler", {
  defaultValue: () => fifo,
});

// One finite wave of distinct misses for a single procedure. The worker sees
// only admitted assignments. Its protocol also validates remote assignments.
export const schedule = Effect.fnUntraced(function* (
  scheduler: Policy,
  inputs: readonly unknown[],
  batch?: { maxSize: number; key?: readonly string[] },
) {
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
      evaluate: () => ({ status: "ready" }),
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
