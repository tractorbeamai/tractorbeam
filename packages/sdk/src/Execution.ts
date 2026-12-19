import * as Context from "effect/Context";
import * as Schema from "effect/Schema";

const CallId = Schema.String.check(Schema.isUUID(4));
export const fields = {
  physicalCallId: CallId,
  attempts: Schema.NonEmptyArray(
    Schema.Struct({
      logicalCallId: CallId,
      attempt: Schema.Int.check(Schema.isGreaterThan(0)),
    }),
  ),
};

// Logical IDs follow input order and survive regrouping. Each new invocation
// gets a fresh physical ID, even when it retries the exact same batch.
export class Execution extends Context.Service<Execution, Schema.Struct.Type<typeof fields>>()(
  "@tractorbeam/sdk/Execution",
) {}
