import * as Inspectable from "effect/Inspectable";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { OutboxError, Status } from "../Outbox.ts";
import { Outcome } from "./physicalCall.ts";
import { Change, type Fields, from, type Query } from "./query.ts";
import { ParentSpan } from "./workerProtocol.ts";

export function Delivery(query: Query<Fields>) {
  return Schema.Struct({
    // An outbox delivers in this order.
    sequence: Schema.Int,
    deliveryId: Schema.String,
    changes: query.schema.pipe(Schema.toType, Change, Schema.Array),
    attempt: Schema.Int,
    readyAt: Schema.Finite,
    trace: Schema.UndefinedOr(ParentSpan),
    status: Status,
  });
}

export type Delivery = {
  readonly sequence: number;
  readonly deliveryId: string;
  readonly changes: readonly Change<unknown>[];
  readonly attempt: number;
  readonly readyAt: number;
  readonly trace: typeof ParentSpan.Type | undefined;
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
