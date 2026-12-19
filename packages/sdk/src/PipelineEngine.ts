import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as Pipeline from "./Pipeline.ts";
import { Change, type Fields, type Query } from "./Query.ts";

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
export class PipelineEngine extends Context.Service<
  PipelineEngine,
  {
    readonly register: (plan: Pipeline.LogicalPlan) => Effect.Effect<Pipeline.Service, EngineError>;
  }
>()("@tractorbeam/sdk/PipelineEngine") {}

/** @stability unstable */
export interface Encoded {
  readonly register: (plan: Pipeline.LogicalPlan) => Effect.Effect<Pipeline.Encoded, EngineError>;
}

/**
 * Builds a typed service from a trusted backend. The adapter checks row
 * shapes; the backend must bind them to the authorized pipeline, requested
 * query and correct frontier.
 *
 * @stability unstable
 */
export const makeEncoded = (backend: Encoded): PipelineEngine["Service"] =>
  PipelineEngine.of({
    register: Effect.fnUntraced(function* (plan) {
      const impl = yield* backend.register(plan);

      function query<F extends Fields>(plan: Query<F>): Pipeline.QueryResult<F, true>;
      function query<F extends Fields, Wait extends boolean>(
        plan: Query<F>,
        options: { readonly wait: Wait },
      ): Pipeline.QueryResult<F, Wait>;

      function query<F extends Fields>(plan: Query<F>, options?: { readonly wait: boolean }) {
        const started = Effect.map(impl.submit(plan), (evaluation) => ({
          await: Effect.flatMap(
            evaluation.await,
            plan.schema.pipe(Schema.toType, Schema.Array, Schema.decodeUnknownEffect),
          ),
        }));

        return options?.wait === false
          ? started
          : Effect.flatMap(started, (evaluation) => evaluation.await);
      }

      return {
        send: (inbox, id, rows) => {
          const encode = inbox.schema.pipe(Schema.toType, Schema.Array, Schema.encodeEffect);
          return encode(rows).pipe(
            EngineError.refail,
            Effect.flatMap((valid) => impl.send(inbox.id, id, valid)),
          );
        },
        query,
        snapshot: (view) =>
          Effect.flatMap(
            impl.snapshot(view.id),
            Schema.decodeUnknownEffect(
              Schema.Struct({
                frontier: Schema.String,
                rows: view.schema.pipe(Schema.toType, Schema.Array),
              }),
            ),
          ),
        subscribe: (view, after) => {
          const decode = Schema.decodeUnknownEffect(
            Schema.Struct({
              frontier: Schema.String,
              changes: view.schema.pipe(Change, Schema.Array),
            }),
          );

          return impl.subscribe(view.id, after).pipe(Stream.mapEffect((frame) => decode(frame)));
        },
      } satisfies Pipeline.Service;
    }),
  });
