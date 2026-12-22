import type * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Order from "effect/Order";

import type * as Resource from "./resource.ts";

// IDs name inputs in this snapshot. The engine includes the compatible
// input group and the function's projected fields in each batch key.
export type Computation = {
  readonly id: number;
  readonly maxSize: number;
  readonly batchKey: readonly unknown[];
};

// Each selection describes one physical dispatch. A retry can regroup computations.
// Only authorization consumes an attempt and starts its timeout. Selecting a batch is free.
export type Candidate = { readonly calls: Arr.NonEmptyReadonlyArray<number> };

// A policy needs the collection to compare tenants, pack batches and reuse warm prefixes.
// A distributed scheduler should read indexed
// relations at one logical time rather than shipping a complete queue to every solver.
export type State = {
  readonly pending: readonly Computation[];
  readonly now: number;
  // Every resource's verdict on one proposed batch, combined as Resource.combine does.
  readonly evaluate: (candidate: Candidate) => Effect.Effect<Resource.Evaluation>;
};

// The application graph says which results are needed. The execution graph chooses
// physical work. Both can lower to DBSP operators. Only the engine commits work: it
// must recheck live demand, batch compatibility, unique claims and all hard constraints.
// Outside-TI: delay every input including clock observations. Feed committed reservations
// back at the next logical time. Otherwise a selection can consume the last slot, retract
// itself, free the slot and repeat. Withdrawal never undoes a committed physical call.
// TODO: Explore user-defined relational operators with indexed partition state and
// change batches for solvers that consume and retract many rows, beyond scalar Fn and batching.
// One free worker slot per selection. Undefined waits for new facts or a resource deadline.
export type Policy = { readonly select: (state: State) => Effect.Effect<Candidate | undefined> };

function compatible(first: Computation, next: Computation) {
  return Equal.equals(first.batchKey, next.batchKey);
}

export function validate(pending: ReadonlyMap<number, Computation>, { calls }: Candidate) {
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
    Effect.gen(function* () {
      let best: Candidate | undefined;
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

        let evaluation = yield* evaluate({ calls });

        while (evaluation.status === "impossible" && calls.length > 1) {
          calls.length = Math.floor(calls.length / 2);
          evaluation = yield* evaluate({ calls });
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
