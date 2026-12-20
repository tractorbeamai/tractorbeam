import { Undeliverable } from "@tractorbeam/sdk/Outbox";
import { EngineError } from "@tractorbeam/sdk/PipelineEngine";
import { Change, type Fields, type Query } from "@tractorbeam/sdk/Query";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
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
  status: "pending" | "undeliverable";
};

// Pending deliveries of one outbox. Its query's schema types the changes.
export function Delivery(query: Query<Fields>): Schema.Schema<Delivery> {
  return Schema.Struct({
    since: Schema.UndefinedOr(Schema.Int),
    deliveryId: Schema.String,
    changes: query.schema.pipe(Schema.toType, Change, Schema.Array),
    attempt: Schema.Int,
    logicalCallId: Schema.String,
    status: Schema.Literals(["pending", "undeliverable"]),
  });
}

// Effect's PersistedQueue defaults: 10 attempts, backing off from 1 second to 5 minutes.
// The persisted attempt count carries the budget across restarts.
// TODO: Let an outbox declaration choose its retry policy, as a Fn does.
const maxAttempts = 10;
const backoff = Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("5 minutes")]);

// An outbox delivers in order until one delivery uses up its attempts.
// After that it stays undeliverable: later deliveries wait behind the failed
// one, and every receipt that depends on them fails instead of waiting.
type State = Data.TaggedEnum<{
  Delivering: {};
  Undeliverable: { readonly error: Undeliverable };
}>;
const State = Data.taggedEnum<State>();

// Replaces or, when update returns undefined, deletes one delivery's row.
const updateRow = (
  rows: readonly Delivery[],
  deliveryId: string,
  update: (row: Delivery) => Delivery | undefined,
): readonly Delivery[] =>
  rows.flatMap((row) => (row.deliveryId === deliveryId ? (update(row) ?? []) : [row]));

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
  abandon: (since: number | undefined, cause: Cause.Cause<EngineError>) => void,
) {
  const rpc = yield* worker.lookup(outbox);
  const queue = yield* Queue.unbounded<Delivery>();
  let state: State = State.Delivering();

  // Acknowledgement deletes the row, which ends the delivery.
  const save = (deliveryId: string, update: (row: Delivery) => Delivery | undefined) =>
    db
      .commit(
        Effect.gen(function* () {
          const tx = yield* Transaction;
          const rows = yield* tx.rows(table);
          yield* tx.replace(table, updateRow(rows, deliveryId, update));
        }),
      )
      .pipe(withWriterLock);

  // Sends until acknowledged or out of attempts, and returns the last attempt.
  // Each count is saved before sending, so a restart resumes it.
  const send = Effect.fnUntraced(function* (delivery: Delivery) {
    const { deliveryId, changes, logicalCallId, since } = delivery;
    let attempt = delivery.attempt;

    const once = Effect.gen(function* () {
      attempt++;
      yield* save(deliveryId, (row) => ({ ...row, attempt }));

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

      yield* save(deliveryId, () => undefined);
    });

    const sent = yield* once.pipe(
      Effect.tapCause((cause) => Effect.sync(() => notifyFailure(since, cause))),
      Effect.retry({ schedule: backoff, times: maxAttempts - attempt - 1 }),
      Effect.result,
    );

    return { sent, attempt };
  });

  // Marks the outbox undeliverable. The saved status keeps it so after a
  // restart even if this write fails, because the attempt count is already saved.
  const deadLetter = Effect.fnUntraced(function* (delivery: Delivery, attempts: number) {
    if (delivery.status === "pending") {
      yield* save(delivery.deliveryId, (row) => ({ ...row, status: "undeliverable" })).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Outbox state not saved", cause)),
      );
    }

    const error = Undeliverable.make({ outbox, deliveryId: delivery.deliveryId, attempts });
    state = State.Undeliverable({ error });
    yield* Effect.logError(`Outbox ${outbox} is undeliverable`, error);

    return error;
  });

  const deliver = Effect.fnUntraced(function* (delivery: Delivery) {
    const error = yield* State.$match(state, {
      Undeliverable: ({ error }) => Effect.succeed(error),
      Delivering: Effect.fnUntraced(function* () {
        if (delivery.status === "undeliverable" || delivery.attempt >= maxAttempts) {
          return yield* deadLetter(delivery, delivery.attempt);
        }

        const { sent, attempt } = yield* send(delivery);

        return Result.isSuccess(sent) ? undefined : yield* deadLetter(delivery, attempt);
      }),
    });

    if (error === undefined) {
      return finish(delivery.since);
    }

    abandon(delivery.since, Cause.fail(EngineError.make({ cause: error })));
  });

  return { queue, run: Stream.fromQueue(queue).pipe(Stream.runForEach(deliver)) };
});
