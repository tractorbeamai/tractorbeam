import * as Inspectable from "effect/Inspectable";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { OutboxError, Status } from "../Outbox.ts";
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
  const keep = () => row;
  const status = row.attempt < budget ? Status.cases.Retrying : Status.cases.Failed;

  return Status.match(row.status, {
    Queued: keep,
    Running: () => ({
      ...row,
      status: status.make({ error: "No acknowledgement before restart" }),
    }),
    Retrying: ({ error }) =>
      row.attempt < budget ? row : { ...row, status: Status.cases.Failed.make({ error }) },
    Succeeded: keep,
    Failed: keep,
  });
}

const ready = Status.isAnyOf(["Queued", "Retrying"]);

export function next(
  row: Delivery | undefined,
  retry: Execution.Retry,
): Execution.Attempt | undefined {
  if (!row || !ready(row.status) || row.attempt >= retry.maxAttempts) {
    return;
  }

  const { deliveryId, changes } = row;
  const attempt = row.attempt + 1;
  return {
    logicalCallId: deliveryId,
    input: { deliveryId, changes },
    attempt,
    delay: Execution.delay(retry, attempt),
  };
}

export function start(row: Delivery): Delivery {
  if (!ready(row.status)) {
    throw new Error(`Cannot start ${row.status._tag} delivery`);
  }

  return { ...row, attempt: row.attempt + 1, status: Status.cases.Running.make({}) };
}

// A writer's error can contain arbitrary application objects. Store a diagnostic
// on both the delivery and its physical call, never the live exception.
export function settle(
  row: Delivery,
  physical: Execution.Running,
  outcome: Execution.Outcome,
  at: number,
  budget: number,
): { delivery: Delivery; physical: Execution.PhysicalCall } {
  if (!Status.guards.Running(row.status) || physical.calls[0].logicalCallId !== row.deliveryId) {
    throw new Error(`Cannot settle delivery ${row.deliveryId}`);
  }

  const reply = Execution.Outcome.$is("Replied")(outcome) ? outcome.replies[0] : undefined;

  if (reply?._tag === "Success") {
    return {
      delivery: { ...row, status: Status.cases.Succeeded.make({}) },
      physical: Execution.finish(physical, outcome, at),
    };
  }

  const failure = reply?._tag === "Failure" ? reply.failure : undefined;
  const cause = Schema.is(OutboxError)(failure) ? failure.cause : failure;
  const error = reply === undefined ? "No acknowledgement" : Inspectable.toStringUnknown(cause);

  const status =
    Execution.Outcome.$is("Rejected")(outcome) || row.attempt < budget
      ? Status.cases.Retrying
      : Status.cases.Failed;

  const diagnostic =
    reply === undefined ? outcome : Execution.Outcome.Replied({ replies: [Result.fail(error)] });

  return {
    delivery: { ...row, status: status.make({ error }) },
    physical: Execution.finish(physical, diagnostic, at),
  };
}
