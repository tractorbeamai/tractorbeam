import * as Inspectable from "effect/Inspectable";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { OutboxError } from "../Outbox.ts";
import type { LogicalCall } from "./logicalCall.ts";
import { Outcome } from "./physicalCall.ts";
import { Change, type Expression, type Fields, from, type Query } from "./query.ts";

// What an outbox's writer receives.
export const Input = (query: Query<Fields>) =>
  Schema.Struct({
    deliveryId: Schema.String,
    changes: query.schema.pipe(Schema.toType, Change, Schema.Array),
  });

// Stored deliveries as queries see them.
export const visible = (deliveries: {
  kind: "table";
  id: string;
  schema: ReturnType<typeof LogicalCall>;
}) =>
  from(deliveries).select(({ logicalCallId, input, attempt, status }) => ({
    deliveryId: logicalCallId,
    changes: (input as unknown as Record<"changes", Expression<unknown, string>>).changes,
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
