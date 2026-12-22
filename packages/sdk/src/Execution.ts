import * as Context from "effect/Context";
import type * as Schema from "effect/Schema";

import type { executionFields } from "./internal/workerProtocol.ts";

// Logical IDs follow input order and survive regrouping. Each new physical call
// gets a fresh physical ID, even when it retries the exact same batch.
export class Execution extends Context.Service<
  Execution,
  Schema.Struct.Type<typeof executionFields>
>()("@tractorbeam/sdk/Execution") {}
