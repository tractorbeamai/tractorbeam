import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

import { table, Transaction, type Storage } from "./storage.ts";
import { StaleAssignment } from "./workerProtocol.ts";

const leases = table(
  "assignments/leases",
  Schema.Struct({
    token: Schema.String,
    pipeline: Schema.String,
    physicalCallId: Schema.String,
    grant: Schema.Int,
    expires: Schema.Finite,
    limit: Schema.NullOr(Schema.Finite),
  }),
);

const receiptTable = table(
  "assignments/receipts",
  Schema.Struct({ token: Schema.String, exit: Schema.Json }),
);

export type Lease = typeof leases.schema.Type;

export const renewAfterMs = 10_000;
const lifetime = 3 * renewAfterMs;

type Authority = Data.TaggedEnum<{
  Live: { lease: Lease };
  Accepted: { exit: Schema.Json };
  Stale: {};
}>;
const Authority = Data.taggedEnum<Authority>();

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

type Read = Storage["Service"]["rows"];

const lookup = Effect.fnUntraced(function* (read: Read, token: string, now: number) {
  const receipts = yield* read(receiptTable);
  const receipt = receipts.find((row) => row.token === token);

  if (receipt) {
    return Authority.Accepted({ exit: receipt.exit });
  }

  const open = yield* read(leases);
  const lease = open.find((row) => row.token === token);
  return lease && now < lease.expires ? Authority.Live({ lease }) : Authority.Stale();
});

export const grant = (lease: Lease) => leases.insert(lease);

export const renew = Effect.fnUntraced(function* (token: string, now: number) {
  const tx = yield* Transaction;
  const authority = yield* lookup(tx.rows, token, now);

  if (!Authority.$is("Live")(authority)) {
    return yield* StaleAssignment.make();
  }

  const { lease } = authority;
  const renewed = { ...lease, expires: Math.min(now + lifetime, lease.limit ?? Infinity) };
  const open = yield* tx.rows(leases);

  yield* tx.replace(
    leases,
    open.map((row) => (row.token === token ? renewed : row)),
  );
});

export const close = Effect.fnUntraced(function* ({ token }: Lease, exit?: Schema.Json) {
  const tx = yield* Transaction;
  const open = yield* tx.rows(leases);

  yield* tx.replace(
    leases,
    open.filter((row) => row.token !== token),
  );

  if (exit !== undefined) {
    yield* receiptTable.insert({ token, exit });
  }
});

export const make = (db: Storage["Service"]) => ({
  open: db.rows(leases),
  // The lease a report may still settle, or undefined if it already did.
  report: Effect.fnUntraced(function* (token: string, exit: Schema.Json, now: number) {
    const authority = yield* lookup(db.rows, token, now).pipe(Effect.orDie);

    return yield* Authority.$match(authority, {
      Accepted: (receipt) =>
        Equal.equals(receipt.exit, exit) ? Effect.undefined : Effect.fail(StaleAssignment.make()),
      Stale: () => Effect.fail(StaleAssignment.make()),
      Live: ({ lease }) => Effect.succeed(lease),
    });
  }),
});
