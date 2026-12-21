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
    executionId: Schema.String,
    grant: Schema.Int,
    expires: Schema.Finite,
    limit: Schema.NullOr(Schema.Finite),
  }).pipe(Schema.encodeKeys({ executionId: "physicalCallId" })),
);

const receiptTable = table(
  "assignments/receipts",
  Schema.Struct({ token: Schema.String, exit: Schema.Json }),
);

export type Lease = typeof leases.schema.Type;

const update = Effect.fnUntraced(function* (
  open: Iterable<Lease>,
  receipt?: typeof receiptTable.schema.Type,
) {
  const tx = yield* Transaction;
  yield* tx.replace(leases, Array.from(open));

  if (receipt) {
    yield* receiptTable.insert(receipt);
  }
});

export const renewAfterMs = 10_000;
const lifetime = 3 * renewAfterMs;

type Authority = Data.TaggedEnum<{
  Live: { lease: Lease };
  Accepted: { exit: Schema.Json };
  Stale: {};
}>;
const Authority = Data.taggedEnum<Authority>();

export const make = Effect.fnUntraced(function* (db: Storage["Service"]) {
  const { rows } = yield* db.snapshot(leases);
  const accepted = yield* db.snapshot(receiptTable);
  const open = new Map(rows.map((lease) => [lease.token, lease]));
  const receipts = new Map(accepted.rows.map(({ token, exit }) => [token, exit]));
  const nextGrant = rows.reduce((next, lease) => Math.max(next, lease.grant + 1), 0);

  function issue(
    pipeline: string,
    executionId: string,
    grant: number,
    at: number,
    timeout: number,
  ) {
    const lease: Lease = {
      token: SecureRandom.uuidV4Unsafe(),
      pipeline,
      executionId,
      grant,
      expires: at + Math.min(lifetime, timeout),
      limit: Number.isFinite(timeout) ? at + timeout : null,
    };

    return {
      token: lease.token,
      write: update([...open.values(), lease]),
      install: Effect.sync(() => {
        open.set(lease.token, lease);
      }),
    };
  }

  function lookup(token: string, now: number): Authority {
    const exit = receipts.get(token);

    if (exit !== undefined) {
      return Authority.Accepted({ exit });
    }

    const lease = open.get(token);
    return lease && now < lease.expires ? Authority.Live({ lease }) : Authority.Stale();
  }

  function report(token: string, exit: Schema.Json, now: number) {
    return Authority.$match(lookup(token, now), {
      Accepted: (receipt) =>
        Equal.equals(receipt.exit, exit) ? Effect.undefined : Effect.fail(StaleAssignment.make()),
      Stale: () => Effect.fail(StaleAssignment.make()),
      Live: ({ lease }) => Effect.succeed(lease),
    });
  }

  function renew(token: string, now: number) {
    const authority = lookup(token, now);

    if (!Authority.$is("Live")(authority)) {
      return;
    }

    const { lease } = authority;
    const renewed = { ...lease, expires: Math.min(now + lifetime, lease.limit ?? Infinity) };
    return {
      write: update(open.values().map((l) => (l.token === token ? renewed : l))),
      install: Effect.sync(() => {
        open.set(token, renewed);
      }),
    };
  }

  function close({ token }: Lease, exit?: Schema.Json) {
    return {
      write: update(
        open.values().filter((l) => l.token !== token),
        exit === undefined ? undefined : { token, exit },
      ),
      install: Effect.sync(() => {
        open.delete(token);

        if (exit !== undefined) {
          receipts.set(token, exit);
        }
      }),
    };
  }

  const outstanding = (pipeline: string, id: string) =>
    open.values().some((lease) => lease.pipeline === pipeline && lease.executionId === id);

  const expired = (now: number) => open.values().filter((lease) => lease.expires <= now);

  const nextExpiry = () =>
    open.values().reduce((at, lease) => Math.min(at, lease.expires), Infinity);

  return { nextGrant, issue, report, renew, close, outstanding, expired, nextExpiry };
});
