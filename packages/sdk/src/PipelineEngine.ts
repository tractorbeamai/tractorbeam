import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as Pipeline from "./Pipeline.ts";
import type { Change } from "./Query.ts";

export class EngineError extends Schema.TaggedError<EngineError>(
  "@tractorbeam/sdk/PipelineEngine/EngineError",
)("EngineError", { cause: Schema.Defect() }) {
  // Wraps every other failure, so a nested EngineError is never wrapped twice.
  static refail<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, EngineError, R> {
    return Effect.mapError(effect, (cause) =>
      Schema.is(EngineError)(cause) ? cause : EngineError.make({ cause }),
    );
  }
}

// The engine cannot resume from this snapshot position.
export class InvalidFrontier extends Schema.TaggedError<InvalidFrontier>(
  "@tractorbeam/sdk/PipelineEngine/InvalidFrontier",
)("InvalidFrontier", { cause: Schema.optional(Schema.Defect()) }) {}

export type Snapshot<A> = { readonly frontier: string; readonly rows: readonly A[] };
export type Frame<A> = { readonly frontier: string; readonly changes: readonly Change<A>[] };

// Like WorkflowEngine.register, this is where a backend takes responsibility
// for planning, admission, dispatch and recovery. A remote engine may do all
// four elsewhere. Neither its storage nor its worker transport is an SDK port.
// TODO: Explore an untyped `PipelineEngine.Encoded` backend plus a typed
// `makeUnsafe` adapter, as in WorkflowEngine and MessageStorage. The adapter
// would own the schema decoding every engine repeats today.
export class PipelineEngine extends Context.Service<
  PipelineEngine,
  {
    readonly register: (plan: Pipeline.Plan) => Effect.Effect<Pipeline.Service, EngineError>;
  }
>()("@tractorbeam/sdk/PipelineEngine") {}
