import { EngineError } from "@tractorbeam/sdk/PipelineEngine";
import { Change, type Fields, type Query } from "@tractorbeam/sdk/Query";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { Database, type Table, Transaction } from "./database.ts";
import type * as Dispatch from "./dispatch.ts";

export type Delivery = {
  since: number | undefined;
  deliveryId: string;
  changes: readonly Change<unknown>[];
  attempt: number;
  logicalCallId: string;
};

// Pending deliveries of one outbox. Its query's schema types the changes.
export function Delivery(query: Query<Fields>): Schema.Schema<Delivery> {
  return Schema.Struct({
    since: Schema.UndefinedOr(Schema.Int),
    deliveryId: Schema.String,
    changes: query.schema.pipe(Schema.toType, Change, Schema.Array),
    attempt: Schema.Int,
    logicalCallId: Schema.String,
  });
}

// The committed table owns delivery. One sequential stream per destination
// keeps retries in order without holding up inference or other destinations.
// TODO: Explore effect/persistence/PersistedQueue for pending deliveries. Its SQL
// store offers with a plain INSERT, so engine-sql could offer inside the commit
// transaction. It reorders, though: a failed element waits out its retry delay
// while later elements for the same destination go first. The memory engine also
// has no SqlClient to share a transaction with.
export const make = Effect.fnUntraced(function* (
  outbox: string,
  table: Table<Delivery>,
  db: Database["Service"],
  worker: ReturnType<typeof Dispatch.from>,
  withWriterLock: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, EngineError>,
  notifyFailure: (since: number | undefined, cause: Cause.Cause<EngineError>) => void,
  finish: (since: number | undefined) => void,
) {
  const rpc = yield* worker.lookup(outbox);
  const queue = yield* Queue.unbounded<Delivery>();

  const deliver = Effect.fnUntraced(function* (delivery: Delivery) {
    const { deliveryId, changes, logicalCallId, since } = delivery;
    let attempt = delivery.attempt;

    // A pending row counts its attempts so a restart resumes the count.
    // Acknowledgement deletes it, which ends the delivery.
    const save = (update: (rows: readonly Delivery[]) => readonly Delivery[]) =>
      db
        .commit(
          Effect.gen(function* () {
            const tx = yield* Transaction;
            const rows = yield* tx.rows(table);
            yield* tx.replace(table, update(rows));
          }),
        )
        .pipe(withWriterLock);

    const attempted = (rows: readonly Delivery[]) =>
      rows.map((row) => (row.deliveryId === deliveryId ? { ...row, attempt } : row));

    const acknowledged = (rows: readonly Delivery[]) =>
      rows.filter((row) => row.deliveryId !== deliveryId);

    const send = Effect.gen(function* () {
      attempt++;
      yield* save(attempted);

      const [report] = yield* worker.dispatch(
        rpc,
        [{ logicalCallId, input: { deliveryId, changes } }],
        attempt,
      );

      if (!Result.isResult(report?.reply)) {
        return yield* EngineError.make({ cause: "Indeterminate outbox delivery" });
      }

      if (Result.isFailure(report.reply)) {
        return yield* EngineError.make({ cause: report.reply.failure });
      }

      yield* save(acknowledged);
    });

    yield* send.pipe(
      Effect.tapCause((cause) => Effect.sync(() => notifyFailure(since, cause))),
      Effect.result,
      Effect.repeat({ until: Result.isSuccess, schedule: Schedule.spaced("1 second") }),
    );

    finish(since);
  });

  return { queue, run: Stream.fromQueue(queue).pipe(Stream.runForEach(deliver)) };
});
