import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { table, Transaction, type Storage } from "./storage.ts";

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

const receipts = table(
  "assignments/receipts",
  Schema.Struct({ token: Schema.String, exit: Schema.Json }),
);

export type Lease = typeof leases.schema.Type;

export const charges = (key: string, demand: Schema.Schema<unknown>) =>
  table(
    `assignments/charges/${key}`,
    Schema.Struct({
      pipeline: Schema.String,
      executionId: Schema.String,
      grant: Schema.Int,
      at: Schema.Finite,
      demand,
    }).pipe(Schema.encodeKeys({ executionId: "physicalCallId" })),
  );

export type Charge = ReturnType<typeof charges>["schema"]["Type"];

export const load = Effect.fnUntraced(function* (db: Storage["Service"]) {
  const open = yield* db.snapshot(leases);
  const accepted = yield* db.snapshot(receipts);
  return { leases: open.rows, receipts: accepted.rows };
});

export const update = Effect.fnUntraced(function* (
  open: Iterable<Lease>,
  receipt?: typeof receipts.schema.Type,
) {
  const tx = yield* Transaction;
  yield* tx.replace(leases, Array.from(open));

  if (receipt) {
    yield* receipts.insert(receipt);
  }
});
