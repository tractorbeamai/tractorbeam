import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

import { from } from "./query.ts";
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
  { key: (lease) => lease.token },
);

const receipts = table(
  "assignments/receipts",
  Schema.Struct({ token: Schema.String, exit: Schema.Json }),
  { key: (receipt) => receipt.token },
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

type Get = Transaction["Service"]["get"];

const lookup = Effect.fnUntraced(function* (get: Get, token: string, now: number) {
  const receipt = yield* get(receipts, token);

  if (receipt) {
    return Authority.Accepted({ exit: receipt.exit });
  }

  const lease = yield* get(leases, token);
  return lease && now < lease.expires ? Authority.Live({ lease }) : Authority.Stale();
});

export const grant = (lease: Lease) => Effect.flatMap(Transaction, (tx) => tx.put(leases, lease));

export const renew = Effect.fnUntraced(function* (token: string, now: number) {
  const tx = yield* Transaction;
  const authority = yield* lookup(tx.get, token, now);

  if (!Authority.$is("Live")(authority)) {
    return yield* StaleAssignment.make();
  }

  const { lease } = authority;
  const expires = Math.min(now + lifetime, lease.limit ?? Infinity);
  yield* tx.put(leases, { ...lease, expires });
});

export const close = Effect.fnUntraced(function* ({ token }: Lease, exit?: Schema.Json) {
  const tx = yield* Transaction;
  yield* tx.delete(leases, token);

  if (exit !== undefined) {
    yield* tx.put(receipts, { token, exit });
  }
});

export const make = Effect.fnUntraced(function* (db: Storage["Service"]) {
  yield* db.define(leases, receipts);

  return {
    open: db.query(from(leases).select((lease) => lease)),
    // The lease a report may still settle, or undefined if it already did.
    report: Effect.fnUntraced(function* (token: string, exit: Schema.Json, now: number) {
      const authority = yield* lookup(db.get, token, now).pipe(Effect.orDie);

      return yield* Authority.$match(authority, {
        Accepted: (receipt) =>
          Equal.equals(receipt.exit, exit) ? Effect.undefined : Effect.fail(StaleAssignment.make()),
        Stale: () => Effect.fail(StaleAssignment.make()),
        Live: ({ lease }) => Effect.succeed(lease),
      });
    }),
  };
});
