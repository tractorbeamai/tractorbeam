import * as Context from "effect/Context";
import type * as Schema from "effect/Schema";

import type { executionFields } from "./internal/workerProtocol.ts";

// Invocation IDs follow input order and survive regrouping. Each retry or
// replay gets a fresh execution ID, even for the same batch.
export class Execution extends Context.Service<
  Execution,
  Schema.Struct.Type<typeof executionFields>
>()("@tractorbeam/sdk/Execution") {}
