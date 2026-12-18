/** @stability unstable */
import type * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";

import { named } from "../internal/service.ts";
import type { PhysicalCall } from "./Scheduler.ts";

// One snapshot per resource. Demand is per computation, consumption per physical call.
// A batch can cost one slot, one request and the sum of its inputs' tokens. GPU memory
// may instead depend on the longest padded input. Row multiplicity measures consumers;
// a single generic weight cannot express any of these costs reliably.
export type State<D> = {
  readonly proposals: readonly (PhysicalCall & {
    readonly demands: Arr.NonEmptyReadonlyArray<D>;
  })[];
  readonly occupied: number;
  readonly now: number;
  readonly consumption: readonly {
    readonly at: number;
    readonly demands: Arr.NonEmptyReadonlyArray<D>;
  }[];
};

// Each capacity row is an independent budget shared by all its charges. Eligibility
// excludes a proposal; preference only ranks it among feasible alternatives.
// Example: free GPU memory is capacity, a supported architecture is eligibility, and
// a warm model is preference. TODO: Key these relations by pool, tenant and placement.
// Lower standard policies to joins, aggregates, windows and TopK where possible. Avoid
// a separate operator per helper. Opaque Effect providers may still need a remote check.
export type Row =
  | {
      readonly available: number;
      // Only a permanent ceiling justifies splitting a batch before admission.
      readonly maximum?: number;
      readonly charges: readonly { call: PhysicalCall; amount: number }[];
    }
  | { readonly call: PhysicalCall; readonly eligible: boolean }
  | { readonly call: PhysicalCall; readonly preference: number };

// These rows inform planning only. Never block inside Fn.run on a scheduling resource:
// the worker would occupy a slot while the user sees a misleading Running state.
// TODO: Explore Kubernetes-style reserve/unreserve across resources. Roll back partial
// claims idempotently and expire abandoned leases. Return concurrency slots on finish,
// but don't refund provider usage already spent. A clock or capacity change should wake
// deferred work for rechecking, not grant permission. Distinguish impossible demands.
export type Policy<D> = (state: State<D>) => readonly Row[];

/** @stability unstable */
export function make<N extends string, D>(name: N, demand: Schema.Schema<D>) {
  const service = named<Policy<D>>()("Resource", name);
  return Object.assign(service, {
    demand,
    layer: (policy: Policy<D>) => Layer.succeed(service, policy),
    request: <I, const F extends string>(
      fn: { id: F; input: Schema.Schema<I> },
      project: (input: I) => D,
    ) => Effect.map(service, (policy) => ({ fn: fn.id, resource: service.key, policy, project })),
  });
}

// Compose facts, not winners. With room for one call each, quota can prefer A while
// a tenant budget prefers B. Intersecting those choices stalls both feasible calls.
// TODO: Compare aging vs. fair share when warm-prefix preference starves cold tenants.
/** @stability unstable */
export function all<D>(...policies: readonly Policy<D>[]): Policy<D> {
  return (state) => policies.flatMap((policy) => policy(state));
}

/** @stability unstable */
export function concurrency<D>(limit: number): Policy<D> {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError("Invalid concurrency");
  }

  return ({ occupied, proposals }) => [
    {
      available: limit - occupied,
      charges: proposals.map((call) => ({ call, amount: 1 })),
    },
  ];
}

// Illustrative snapshot computation: start full, replay committed usage in time order.
// TODO: Maintain balance incrementally and wake the queue on refill. Account for unspent
// reservations atomically at admission and reconcile estimated cost with actual usage.
/** @stability unstable */
export function tokenBucket<D>(options: {
  capacity: number;
  refillMs: number;
  cost: (demands: Arr.NonEmptyReadonlyArray<D>) => number;
}): Policy<D> {
  const { capacity, refillMs, cost } = options;

  if (![capacity, refillMs].every((n) => Number.isFinite(n) && n > 0)) {
    throw new RangeError("Invalid token bucket");
  }

  return ({ consumption, now, proposals }) => {
    const events = consumption.toSorted((a, b) => a.at - b.at);
    let balance = capacity;
    let last = events[0]?.at ?? now;

    const refill = (at: number) =>
      Math.min(capacity, balance + ((at - last) * capacity) / refillMs);

    for (const event of events) {
      balance = refill(event.at) - cost(event.demands);
      last = event.at;
    }

    return [
      {
        available: refill(now),
        maximum: capacity,
        charges: proposals.map((call) => ({ call, amount: cost(call.demands) })),
      },
    ];
  };
}
