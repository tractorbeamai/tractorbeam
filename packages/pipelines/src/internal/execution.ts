import * as Context from "effect/Context";
import * as Schema from "effect/Schema";

const CallId = Schema.String.check(Schema.isUUID(4));
export const executionFields = {
  physicalCallId: CallId,
  attempts: Schema.NonEmptyArray(
    Schema.Struct({
      logicalCallId: CallId,
      attempt: Schema.Int.check(Schema.isGreaterThan(0)),
    }),
  ),
};

export const ParentSpan = Schema.Struct({
  traceId: Schema.String,
  spanId: Schema.String,
  sampled: Schema.Boolean,
});

// Logical IDs follow input order and survive regrouping. Each new physical call
// gets a fresh physical ID, even when it retries the exact same batch.
export class Execution extends Context.Service<
  Execution,
  Schema.Struct.Type<typeof executionFields>
>()(
  // Providers and handlers must agree on the public service key across SDK versions.
  // @effect-diagnostics-next-line deterministicKeys:off
  "@tractorbeam/pipelines/Execution",
) {}
