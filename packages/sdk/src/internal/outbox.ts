import * as Inspectable from "effect/Inspectable";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { OutboxError, Status } from "../Outbox.ts";
import type * as Dispatch from "./dispatch.ts";
import * as Execution from "./execution.ts";
import { Change, type Fields, type Query } from "./query.ts";

export function Delivery(query: Query<Fields>): Schema.Schema<Delivery> {
  return Schema.Struct({
    since: Schema.UndefinedOr(Schema.Int),
    deliveryId: Schema.String,
    changes: query.schema.pipe(Schema.toType, Change, Schema.Array),
    attempt: Schema.Int,
    status: Status,
  });
}

export type Delivery = {
  readonly since: number | undefined;
  readonly deliveryId: string;
  readonly changes: readonly Change<unknown>[];
  readonly attempt: number;
  readonly status: Status;
};

export function unacknowledged(row: Delivery) {
  return !Status.guards.Succeeded(row.status);
}

export function resume(row: Delivery, budget: number): Delivery {
  if (
    !Status.guards.Running(row.status) &&
    !(Status.guards.Retrying(row.status) && row.attempt >= budget)
  ) {
    return row;
  }

  const error = Status.guards.Retrying(row.status)
    ? row.status.error
    : "No acknowledgement before restart";

  const status = row.attempt < budget ? Status.cases.Retrying : Status.cases.Failed;
  return { ...row, status: status.make({ error }) };
}

// A writer's error can contain arbitrary application objects. Store a diagnostic
// on both the delivery and its physical call, never the live exception.
export function record(
  history: Execution.History,
  outbox: string,
  row: Delivery,
  update: Dispatch.Update,
): Delivery {
  const attempt = update.report.attempt;

  if (Execution.Event.$is("Started")(update)) {
    Execution.record(history, [update], outbox);
    return { ...row, attempt, status: Status.cases.Running.make({}) };
  }

  const { reply } = update.report;

  if (reply?._tag === "Success") {
    Execution.record(history, [update], outbox);
    return { ...row, attempt, status: Status.cases.Succeeded.make({}) };
  }

  const failure = reply?._tag === "Failure" ? reply.failure : undefined;
  const cause = Schema.is(OutboxError)(failure) ? failure.cause : failure;
  const error = reply === undefined ? "No acknowledgement" : Inspectable.toStringUnknown(cause);

  Execution.record(
    history,
    [
      {
        ...update,
        report: { ...update.report, reply: reply === undefined ? undefined : Result.fail(error) },
      },
    ],
    outbox,
  );

  const status = update.retry ? Status.cases.Retrying : Status.cases.Failed;
  return { ...row, attempt, status: status.make({ error }) };
}
