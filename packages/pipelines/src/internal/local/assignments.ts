import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

import { Database, table, Transaction } from "../database/database.ts";
import { EngineError } from "../engine.ts";
import { physicalCallId } from "../execution/attempt.ts";
import type { Work } from "../execution/work.ts";
import { eq, type Input, from, lte, max, min, view } from "../query/query.ts";
import { encode } from "../query/value.ts";
import { StaleAssignment } from "../worker/protocol.ts";

const Lease = Schema.Struct({
  token: Schema.String,
  pipeline: Schema.String,
  physicalCallId,
  grant: Schema.Int,
  expires: Schema.Finite,
  limit: Schema.NullOr(Schema.Finite),
});

export type Lease = typeof Lease.Type;

const Id = Schema.Struct({ id: Schema.String });
const At = Schema.Struct({ at: Schema.Finite });

/** The physical calls that hold a slot. */
export type Holders = Input<string, typeof Id.fields>;

export const renewAfterMs = 10_000;
const lifetime = 3 * renewAfterMs;

export function issue(
  pipeline: string,
  physicalCallId: string,
  grant: number,
  at: number,
  timeout: number,
): Lease {
  return {
    token: SecureRandom.uuidV4Unsafe(),
    pipeline,
    physicalCallId,
    grant,
    expires: at + Math.min(lifetime, timeout),
    limit: Number.isFinite(timeout) ? at + timeout : null,
  };
}

const extend = (lease: Lease, now: number): Lease => ({
  ...lease,
  expires: Math.min(now + lifetime, lease.limit ?? Infinity),
});

/** The right of each outbound worker to report one physical call. */
export const leases = table("tb_assignments/leases", Lease, { key: (lease) => lease.token });

const receipts = table(
  "tb_assignments/receipts",
  Schema.Struct({ token: Schema.String, exit: Schema.Json }),
  { key: (receipt) => receipt.token },
);

const ledger = (resource: string, demand: Schema.Schema<unknown>) =>
  table(
    `tb_assignments/charges/${resource}`,
    Schema.Struct({
      pipeline: Schema.String,
      physicalCallId,
      grant: Schema.Int,
      // The input's position in its batch.
      member: Schema.Int,
      at: Schema.Finite,
      demand,
    }),
    { key: ({ grant, member }) => encode([grant, member]) },
  );

export type Ledger = ReturnType<typeof ledger>;
export type Charge = Ledger["schema"]["Type"];

// What starting a physical call reserves: a lease for an outbound worker, and
// charges by resource.
export type Grant = {
  readonly lease: Lease | undefined;
  readonly charges: ReadonlyMap<string, readonly Charge[]>;
};

/**
 * The physical calls that hold a slot: those running, and any lease whose pipeline
 * hasn't registered.
 */
export function holders(
  registered: ReadonlyMap<string, { readonly work: Pick<Work, "running"> }>,
): Holders {
  const names = {
    id: "registered",
    schema: Id,
    values: Array.from(registered.keys(), (id) => ({ id })),
  };

  const unopened = view(
    "unopened",
    from(leases)
      .whereNotExists(names, (lease, pipeline) => eq(lease.pipeline, pipeline.id))
      .select((lease) => ({ id: lease.physicalCallId })),
  );

  return {
    id: "holders",
    schema: Id,
    unionAll: [unopened, ...Array.from(registered.values(), ({ work }) => work.running)],
  };
}

// The leases that ended by now.
function ended(now: number) {
  return view(
    "ended",
    from(leases)
      .whereExists({ id: "now", schema: At, values: [{ at: now }] }, (lease, { at }) =>
        lte(lease.expires, at),
      )
      .select((lease) => lease),
  );
}

/** Ends a lease, with a receipt if its worker reported. Joins the caller's transaction. */
export const close = Effect.fnUntraced(function* ({ token }: Lease, exit?: Schema.Json) {
  const tx = yield* Transaction;
  yield* tx.delete(leases, token);

  if (exit !== undefined) {
    yield* tx.put(receipts, { token, exit });
  }
});

export type Assignments = Effect.Success<ReturnType<typeof make>>;

/**
 * The leases, receipts and charges that every pipeline of an engine shares.
 * `demands` gives the schema of what a call can be charged for each resource.
 */
export const make = Effect.fnUntraced(function* (
  demands: ReadonlyMap<string, Schema.Schema<unknown>>,
) {
  const db = yield* Database;

  const ledgers = new Map(
    Array.from(demands, ([resource, demand]) => [resource, ledger(resource, demand)]),
  );

  for (const table of [leases, receipts, ...ledgers.values()]) {
    yield* db.defineTable(table);
  }

  const Grants = Schema.Struct({ grant: Schema.Int });

  const grants = {
    id: "grants",
    schema: Grants,
    unionAll: [
      from(leases).select(({ grant }) => ({ grant })),
      ...Array.from(ledgers.values(), (charges) =>
        from(charges).select(({ grant }) => ({ grant })),
      ),
    ],
  };

  const last = view(
    "last",
    from(grants).aggregate(({ grant }) => ({ grant: max(grant) })),
  );

  const [granted] = yield* db.rows(last);

  for (const charges of ledgers.values()) {
    // Fails if the resource's demand schema changed.
    yield* db.rows(
      from(charges)
        .select(({ demand }) => ({ demand }))
        .distinct(),
    );
  }

  const live = Effect.fnUntraced(function* (
    read: Pick<Database["Service"], "get">,
    token: string,
    now: number,
  ) {
    const lease = yield* read.get(leases, token).pipe(Effect.orDie);
    return lease && now < lease.expires ? lease : yield* StaleAssignment.make();
  });

  return {
    ledgers,
    // Higher than every grant on record.
    nextGrant: (granted?.grant ?? -1) + 1,
    // The leases that ended by now.
    expired: (now: number) => db.rows(ended(now)).pipe(EngineError.refail),
    // When the next lease ends.
    nextExpiry: db.rows(from(leases).aggregate((lease) => ({ at: min(lease.expires) }))).pipe(
      Effect.map(([next]) => next?.at ?? Infinity),
      EngineError.refail,
    ),
    // The lease a report may still settle, or undefined if it already did.
    report: Effect.fnUntraced(function* (token: string, exit: Schema.Json, now: number) {
      const receipt = yield* db.get(receipts, token).pipe(Effect.orDie);

      if (!receipt) {
        return yield* live(db, token, now);
      }

      return Equal.equals(receipt.exit, exit) ? undefined : yield* StaleAssignment.make();
    }),
    renew: (token: string, now: number) =>
      db
        .transaction(
          Effect.gen(function* () {
            const tx = yield* Transaction;
            const lease = yield* live(tx, token, now);
            yield* tx.put(leases, extend(lease, now)).pipe(Effect.orDie);
          }),
        )
        .pipe(Effect.catchTag(["DatabaseError", "ViewError"], Effect.die)),
    // Closes a lease whose call no registered pipeline is running.
    release: (lease: Lease) => db.transaction(close(lease)).pipe(EngineError.refail),
    // Records what a start spends. Joins the caller's transaction.
    reserve: Effect.fnUntraced(function* ({ lease, charges }: Grant) {
      const tx = yield* Transaction;

      if (lease) {
        yield* tx.put(leases, lease);
      }

      for (const [resource, rows] of charges) {
        for (const row of rows) {
          yield* tx.put(ledgers.get(resource)!, row);
        }
      }
    }),
  };
}, EngineError.refail);
