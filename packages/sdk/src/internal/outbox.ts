import * as Inspectable from "effect/Inspectable";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { OutboxError, Status } from "../Outbox.ts";
import { Outcome, type Attempt, type Ended } from "./physicalCall.ts";
import type { EngineError } from "./pipelineEngine.ts";
import { Change, type Fields, from, type Query } from "./query.ts";
import { delay, type Retry } from "./retry.ts";

export function Delivery(query: Query<Fields>) {
  return Schema.Struct({
    // An outbox delivers in this order.
    sequence: Schema.Int,
    since: Schema.UndefinedOr(Schema.Int),
    deliveryId: Schema.String,
    changes: query.schema.pipe(Schema.toType, Change, Schema.Array),
    attempt: Schema.Int,
    status: Status,
  });
}

export type Delivery = {
  readonly sequence: number;
  readonly since: number | undefined;
  readonly deliveryId: string;
  readonly changes: readonly Change<unknown>[];
  readonly attempt: number;
  readonly status: Status;
};

// Stored deliveries as queries see them.
export const visible = (deliveries: {
  kind: "table";
  id: string;
  schema: ReturnType<typeof Delivery>;
}) =>
  from(deliveries).select(({ deliveryId, changes, attempt, status }) => ({
    deliveryId,
    changes,
    attempt,
    status,
  }));

export const exhausted = Status.isAnyOf(["Failed", "Indeterminate"]);
const ready = Status.isAnyOf(["Queued", "Retrying"]);
const unfinished = Status.isAnyOf(["Running", "Retrying", "Stopped"]);

export function next(
  { status, deliveryId, changes, attempt }: Delivery,
  retry: Retry,
): Attempt | undefined {
  if (!ready(status)) {
    return;
  }

  return {
    logicalCallId: deliveryId,
    input: { deliveryId, changes },
    attempt: attempt + 1,
    delay: delay(retry, attempt + 1),
  };
}

export function start(row: Delivery): Delivery {
  if (!ready(row.status)) {
    throw new Error(`Cannot start ${row.status._tag}`);
  }

  return { ...row, attempt: row.attempt + 1, status: Status.cases.Running.make({}) };
}

export function stop(row: Delivery, { cause }: EngineError): Delivery {
  if (!ready(row.status) && !Status.guards.Running(row.status)) {
    throw new Error(`Cannot stop ${row.status._tag}`);
  }

  const reason = Inspectable.toStringUnknown(cause, 0);
  return { ...row, status: Status.cases.Stopped.make({ reason }) };
}

function acknowledgement(reply: Ended["reply"], remaining: boolean): Status {
  if (Result.isResult(reply) && Result.isSuccess(reply)) {
    return Status.cases.Succeeded.make({});
  }

  const error = Result.isResult(reply) ? String(reply.failure) : undefined;

  if (remaining) {
    return Status.cases.Retrying.make({ error: error ?? "No acknowledgement" });
  }

  return error === undefined
    ? Status.cases.Indeterminate.make({})
    : Status.cases.Failed.make({ error });
}

export function settle(row: Delivery, reply: Ended["reply"], budget: number): Delivery {
  if (!Status.guards.Running(row.status)) {
    throw new Error(`Cannot settle ${row.status._tag}`);
  }

  return { ...row, status: acknowledgement(reply, row.attempt < budget) };
}

export function recover(row: Delivery, last: Ended | undefined, budget: number): Delivery {
  if (!unfinished(row.status)) {
    return row;
  }

  const status = last
    ? acknowledgement(last.reply, row.attempt < budget)
    : Status.cases.Queued.make({});

  return { ...row, status };
}

// Store the same diagnostic on the delivery and physical call, never a live exception.
export function diagnostic(outcome: Outcome): Outcome {
  if (!Outcome.$is("Replied")(outcome)) {
    return outcome;
  }

  const reply = outcome.replies[0]!;

  if (!Result.isResult(reply) || Result.isSuccess(reply)) {
    return outcome;
  }

  const cause = Schema.is(OutboxError)(reply.failure) ? reply.failure.cause : reply.failure;
  return Outcome.Replied({ replies: [Result.fail(Inspectable.toStringUnknown(cause))] });
}
