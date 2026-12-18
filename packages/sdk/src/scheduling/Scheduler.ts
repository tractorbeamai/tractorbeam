/** @stability unstable */
import type * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type * as Schema from "effect/Schema";

import type { Handler } from "../Fn.ts";
import { executeBatch } from "../internal/procedure.ts";

// Local ids are positions within a single finite queue. The application graph owns demand.
// Tractorbeam derives candidates by excluding terminal outcomes and active claims.
// For shared work, consolidate Z-set weights by key before scheduling: +2 then -1 still
// needs one result. At zero, withdraw pending work. A late result cannot recreate demand.
// TODO: Define cancellation of running work separately from retracting its last consumer.
export type Computation = { readonly id: number; readonly batchKey?: Schema.Json };

// Each proposal describes one physical dispatch. A retry can regroup computations.
// TODO: Give each admitted dispatch a fresh durable identity. Charge an attempt per computation
// and start its timeout only on worker start. Batch formation, quota waits, reservations
// and placement all remain Queued. A failed placement consumes no function retry.
export type PhysicalCall = { readonly calls: Arr.NonEmptyReadonlyArray<number> };

// A policy needs the collection to compare tenants, pack batches and reuse warm prefixes.
// The local iterable is valid during propose. A distributed scheduler should read indexed
// relations at one logical time rather than shipping a complete queue to every solver.
export type State = {
  readonly pending: Iterable<Computation>;
  readonly maxSize: number;
};

// The application graph says which results are needed. The execution graph chooses
// physical work. Both can lower to DBSP operators. Only the engine commits work: it
// must recheck live demand, batch compatibility, unique claims and all hard constraints.
// TODO: Allow zero or many proposals as a maintained relation. Feed committed reservations
// back at the next logical time. Otherwise a proposal can consume the last slot, retract
// itself, free the slot and repeat. Withdrawal never undoes a committed execution.
// TODO: Explore user-defined relational operators with indexed partition state and Z-set
// deltas for solvers that consume and retract many rows, beyond scalar Fn and batching.
export type Policy = { readonly propose: (state: State) => Effect.Effect<PhysicalCall> };

// Strict FIFO stops at the first incompatible key. This finite queue is already closed,
// so flush a partial batch immediately. TODO: Bound waiting by maxWait on live streams.
// Compare FIFO against tenant fairness, prefix affinity and heterogeneous GPU placement.
// A solver may shrink a proposed batch to fit quota before admission without changing
// logical results. Avoid enumerating every possible subset of pending calls.
/** @stability unstable */
export const fifo: Policy = {
  propose: ({ pending, maxSize }) =>
    Effect.sync(() => {
      const calls: number[] = [];
      let first: Computation | undefined;

      for (const call of pending) {
        first ??= call;

        if (!Equal.equals(first.batchKey, call.batchKey)) {
          break;
        }

        calls.push(call.id);

        if (calls.length === maxSize) {
          break;
        }
      }

      if (!first) {
        throw new Error("Expected pending work");
      }

      return { calls: [first.id, ...calls.slice(1)] as const };
    }),
};

/** @stability unstable */
export const Scheduler = Context.Reference<Policy>("tractorbeam/Scheduler", {
  defaultValue: () => fifo,
});

// Finite scheduling harness only. Deployed workers receive a batch that the
// engine has already admitted, and never see the other pending computations.
export function execute<I, O, E>(handler: Handler<I, O, E>, inputs: readonly NoInfer<I>[]) {
  return Effect.gen(function* () {
    const scheduler = yield* Scheduler;
    const maxSize = handler.batch?.maxSize ?? 1;

    if (!Number.isSafeInteger(maxSize) || maxSize < 1) {
      return yield* Effect.die("Invalid batch size");
    }

    const pending = new Map(
      inputs.map((input, id) => [
        id,
        { id, logicalCallId: SecureRandom.uuidV4Unsafe(), batchKey: handler.batch?.key?.(input) },
      ]),
    );

    const results: O[] = [];
    const state = { pending: { [Symbol.iterator]: () => pending.values() }, maxSize };

    while (pending.size) {
      const { calls: ids } = yield* scheduler.propose(state);

      if (
        ids.length === 0 ||
        new Set(ids).size !== ids.length ||
        ids.some((id) => !pending.has(id))
      ) {
        return yield* Effect.die("Invalid physical call");
      }

      // Invalid proposals are harness defects. Only declared Fn failures reach callers.
      const outputs = yield* executeBatch(handler, {
        physicalCallId: SecureRandom.uuidV4Unsafe(),
        logicalCallIds: [
          pending.get(ids[0])!.logicalCallId,
          ...ids.slice(1).map((id) => pending.get(id)!.logicalCallId),
        ],
        attempt: 1,
        inputs: [inputs[ids[0]]!, ...ids.slice(1).map((id) => inputs[id]!)],
      }).pipe(Effect.orDie, Effect.flatMap(Effect.fromResult));

      for (const [index, id] of ids.entries()) {
        results[id] = outputs[index]!;
        pending.delete(id);
      }
    }

    return results;
  });
}
