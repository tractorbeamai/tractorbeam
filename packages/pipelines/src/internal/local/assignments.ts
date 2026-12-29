import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type * as Schema from "effect/Schema";

import { EngineError } from "../engine.ts";
import type { Charge, Lease } from "../storage/assignments.ts";
import { Storage } from "../storage/storage.ts";
import { StaleAssignment } from "../worker/protocol.ts";

export const renewAfterMs = 10_000;
const lifetime = 3 * renewAfterMs;

export function issue(
  physicalCallId: string,
  at: number,
  timeout: number,
): Omit<Lease, "pipeline"> {
  return {
    token: SecureRandom.uuidV4Unsafe(),
    physicalCallId,
    expires: at + Math.min(lifetime, timeout),
    limit: Number.isFinite(timeout) ? at + timeout : null,
  };
}

// What starting a physical call reserves: a lease for an outbound worker, and
// charges by resource.
export type Grant = {
  readonly lease: Omit<Lease, "pipeline"> | undefined;
  readonly charges: ReadonlyMap<string, readonly Charge[]>;
};

export type Assignments = Effect.Success<ReturnType<typeof make>>;

/**
 * Grants and settles the right to run physical calls, which every pipeline of an engine
 * shares. `demands` gives the schema of what a logical call can be charged for each resource.
 */
export const make = Effect.fnUntraced(function* (
  demands: ReadonlyMap<string, Schema.Schema<unknown>>,
) {
  const { openAssignments, transaction } = yield* Storage;
  const stored = yield* openAssignments(demands);

  // An engine that runs its own physical calls takes no leases, and the last one ended.
  yield* transaction(stored.abandonPhysicalCalls);

  const live = Effect.fnUntraced(function* (token: string, now: number) {
    const lease = yield* stored.getLease(token).pipe(Effect.orDie);
    return lease && now < lease.expires ? lease : yield* StaleAssignment.make();
  });

  /** Ends a lease, and records what its worker reported. Joins the caller's transaction. */
  const close = Effect.fnUntraced(function* ({ token }: Lease, exit?: Schema.Json) {
    yield* stored.deleteLease(token);

    if (exit !== undefined) {
      yield* stored.createReport(token, exit);
    }
  });

  return {
    charges: stored.charges,
    expired: (now: number) => EngineError.refail(stored.listExpiredLeases(now)),
    nextExpiry: stored.getNextLeaseExpiry.pipe(
      Effect.map((at) => at ?? Infinity),
      EngineError.refail,
    ),
    // The lease a report may still settle, or undefined if it already did.
    report: Effect.fnUntraced(function* (token: string, exit: Schema.Json, now: number) {
      const report = yield* stored.getReport(token).pipe(Effect.orDie);

      if (!report) {
        return yield* live(token, now);
      }

      return Equal.equals(report.exit, exit) ? undefined : yield* StaleAssignment.make();
    }),
    renew: (token: string, now: number) =>
      transaction(
        Effect.gen(function* () {
          const { limit } = yield* live(token, now);
          yield* stored.updateLeaseExpiry(token, Math.min(now + lifetime, limit ?? Infinity));
        }),
      ).pipe(Effect.catchTag("StorageError", Effect.die)),
    close,
    // Closes a lease whose physical call no registered pipeline is running.
    release: (lease: Lease) =>
      transaction(
        Effect.andThen(close(lease), stored.abandonPhysicalCall(lease.physicalCallId)),
      ).pipe(EngineError.refail),
    // Records what a start spends. Joins the caller's transaction.
    reserve: Effect.fnUntraced(function* ({ lease, charges }: Grant) {
      if (lease) {
        yield* stored.createLease(lease);
      }

      for (const [resource, rows] of charges) {
        yield* stored.createCharges(resource, rows);
      }
    }),
  };
}, EngineError.refail);
