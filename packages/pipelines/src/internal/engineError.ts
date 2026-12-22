import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class EngineError extends Schema.TaggedError<EngineError>(
  "@tractorbeam/pipelines/PipelineEngine/EngineError",
)("EngineError", { cause: Schema.Defect() }) {
  // Wraps every other failure, so a nested EngineError is never wrapped twice.
  static refail<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, EngineError, R> {
    return Effect.mapError(effect, (cause) =>
      Schema.is(EngineError)(cause) ? cause : EngineError.make({ cause }),
    );
  }
}
