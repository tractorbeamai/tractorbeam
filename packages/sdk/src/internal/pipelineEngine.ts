import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { Insert } from "../Inbox.ts";
import type * as Pipeline from "./pipeline.ts";
import { Change, type Fields, type Query } from "./query.ts";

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
export class InvalidCursor extends Schema.TaggedError<InvalidCursor>(
  "@tractorbeam/sdk/PipelineEngine/InvalidCursor",
)("InvalidCursor", { cause: Schema.optional(Schema.Defect()) }) {}

export type Snapshot<A> = { readonly cursor: string; readonly rows: readonly A[] };
export type Frame<A> = { readonly cursor: string; readonly changes: readonly Change<A>[] };

// Like WorkflowEngine.register, this is where a backend takes responsibility
// for planning, admission, dispatch and recovery. A remote engine may do all
// four elsewhere. Neither its storage nor its worker transport is an SDK port.
export class PipelineEngine extends Context.Service<
  PipelineEngine,
  {
    readonly register: (plan: Pipeline.LogicalPlan) => Effect.Effect<Pipeline.Service, EngineError>;
  }
>()("@tractorbeam/sdk/internal/pipelineEngine") {}

export interface Encoded {
  readonly register: (plan: Pipeline.LogicalPlan) => Effect.Effect<Pipeline.Encoded, EngineError>;
}

export type Evaluate = ReturnType<typeof makeEvaluate>;

type Rows<F extends Fields> = readonly Schema.Struct.Type<F>[];
export type ReadError = EngineError | Schema.SchemaError;

function makeEvaluate(impl: Pipeline.Encoded) {
  function start(
    statement: Pipeline.Statement,
    id?: string,
  ): Effect.Effect<Pipeline.Evaluation<void | readonly unknown[]>, EngineError> {
    if ("inbox" in statement) {
      if (id === undefined) {
        return Effect.fail(EngineError.make({ cause: "An insert requires a batch ID" }));
      }

      const encode = statement.schema.pipe(Schema.toType, Schema.Array, Schema.encodeEffect);
      return encode(statement.rows).pipe(
        EngineError.refail,
        Effect.flatMap((valid) => impl.send(statement.inbox, id, valid)),
      );
    }

    return Effect.map(impl.submit(statement), (evaluation) => ({
      await: Effect.flatMap(
        evaluation.await,
        statement.schema.pipe(Schema.toType, Schema.Array, Schema.decodeUnknownEffect),
      ),
    }));
  }

  function evaluate(
    statement: Insert,
    options: { readonly id: string; readonly wait?: true },
  ): Effect.Effect<void, EngineError>;
  function evaluate(
    statement: Insert,
    options: { readonly id: string; readonly wait: false },
  ): Effect.Effect<Pipeline.InsertEvaluation, EngineError>;
  function evaluate(
    statement: Insert,
    options: { readonly id: string; readonly wait?: boolean },
  ): Effect.Effect<void | Pipeline.InsertEvaluation, EngineError>;
  function evaluate<F extends Fields>(
    statement: Query<F>,
    options?: { readonly wait?: true; readonly id?: never },
  ): Effect.Effect<Rows<F>, ReadError>;
  function evaluate<F extends Fields>(
    statement: Query<F>,
    options: { readonly wait: false; readonly id?: never },
  ): Effect.Effect<Pipeline.Evaluation<Rows<F>>, EngineError>;
  function evaluate<F extends Fields>(
    statement: Query<F>,
    options?: { readonly wait?: boolean; readonly id?: never },
  ): Effect.Effect<Rows<F> | Pipeline.Evaluation<Rows<F>>, ReadError>;

  function evaluate(
    statement: Pipeline.Statement,
    options?: { id?: string; wait?: boolean },
  ): Effect.Effect<
    void | readonly unknown[] | Pipeline.Evaluation<void | readonly unknown[]>,
    ReadError
  > {
    const started = start(statement, options?.id);
    return options?.wait === false
      ? started
      : Effect.flatMap(started, (evaluation) => evaluation.await);
  }

  return evaluate;
}

/**
 * Builds a typed service from a trusted backend. The adapter checks row
 * shapes; the backend must bind them to the authorized pipeline, requested
 * query and correct cursor.
 */
export const makeUnsafe = (backend: Encoded): PipelineEngine["Service"] =>
  PipelineEngine.of({
    register: Effect.fnUntraced(function* (plan) {
      const impl = yield* backend.register(plan);

      return {
        evaluate: makeEvaluate(impl),
        snapshot: (view) =>
          Effect.flatMap(
            impl.snapshot(view.id),
            Schema.decodeUnknownEffect(
              Schema.Struct({
                cursor: Schema.String,
                rows: view.schema.pipe(Schema.toType, Schema.Array),
              }),
            ),
          ),
        subscribe: (view, after) => {
          const decode = Schema.decodeUnknownEffect(
            Schema.Struct({
              cursor: Schema.String,
              changes: view.schema.pipe(Change, Schema.Array),
            }),
          );

          return impl.subscribe(view.id, after).pipe(Stream.mapEffect((frame) => decode(frame)));
        },
      } satisfies Pipeline.Service;
    }),
  });
