import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { Any as Inbox, Insert } from "../Inbox.ts";
import { Change, type Fields, type Query } from "./query/query.ts";
import type * as Pipeline from "./registration/pipeline.ts";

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

// The engine cannot resume from this snapshot position.
export class InvalidCursor extends Schema.TaggedError<InvalidCursor>(
  "@tractorbeam/pipelines/PipelineEngine/InvalidCursor",
)("InvalidCursor", { cause: Schema.optional(Schema.Defect()) }) {}

export type Snapshot<A> = { readonly cursor: string; readonly rows: readonly A[] };
export type Frame<A> = { readonly cursor: string; readonly changes: readonly Change<A>[] };

// Each declaration gets a distinct service identity even when two share a client or row type.
// The type identifier stays short; the runtime key follows the package's path scheme.
export function named<A>() {
  return <K extends string, N extends string>(kind: K, name: N) =>
    Context.Service<`${K}/${N}`, A>(`@tractorbeam/pipelines/${kind}/${name}`);
}

// Like WorkflowEngine.register, this is where a backend takes responsibility
// for planning, admission, dispatch and recovery. A remote engine may do all
// four elsewhere. Neither its storage nor its worker transport is an SDK port.
export class PipelineEngine extends Context.Service<
  PipelineEngine,
  {
    readonly register: (
      plan: Pipeline.LogicalPlan,
      inboxes: readonly Inbox[],
    ) => Effect.Effect<Pipeline.Service, EngineError>;
  }
>()("@tractorbeam/pipelines/internal/engine/PipelineEngine") {}

interface Encoded {
  readonly register: (plan: Pipeline.LogicalPlan) => Effect.Effect<Pipeline.Encoded, EngineError>;
}

export type Evaluate = ReturnType<typeof makeEvaluate>;

type Rows<F extends Fields> = readonly Schema.Struct.Type<F>[];
export type ReadError = EngineError | Schema.SchemaError;

const send = Effect.fnUntraced(function* (
  impl: Pipeline.Encoded,
  inbox: Inbox,
  rows: readonly unknown[],
  initial = false,
) {
  const encode = inbox.schema.pipe(Schema.toType, Schema.Array, Schema.encodeEffect);
  const valid = yield* encode(rows).pipe(EngineError.refail);

  const inputs = yield* Effect.try({
    try: () =>
      valid.map((value, index) => {
        if (inbox.recordKey) {
          return { value, key: `record:${inbox.recordKey(value)}` };
        }

        return initial ? { value, key: `initial:${index}` } : { value };
      }),
    catch: (cause) => EngineError.make({ cause }),
  });

  return yield* impl.send(inbox.id, inputs);
});

function makeEvaluate(impl: Pipeline.Encoded, inboxes: readonly Inbox[]) {
  function start(
    statement: Pipeline.Statement,
  ): Effect.Effect<Pipeline.Evaluation<void | readonly unknown[]>, EngineError> {
    if ("inbox" in statement) {
      const inbox = inboxes.find(({ id }) => id === statement.inbox);
      return inbox
        ? send(impl, inbox, statement.rows)
        : Effect.fail(EngineError.make({ cause: `Unknown inbox: ${statement.inbox}` }));
    }

    const decode = statement.schema.pipe(Schema.toType, Schema.Array, Schema.decodeUnknownEffect);
    return Effect.map(impl.submit(statement), (evaluation) => Effect.flatMap(evaluation, decode));
  }

  function evaluate(
    statement: Insert,
    options?: { readonly wait?: true },
  ): Effect.Effect<void, EngineError>;
  function evaluate(
    statement: Insert,
    options: { readonly wait: false },
  ): Effect.Effect<Pipeline.InsertEvaluation, EngineError>;
  function evaluate(
    statement: Insert,
    options?: { readonly wait?: boolean },
  ): Effect.Effect<void | Pipeline.InsertEvaluation, EngineError>;
  function evaluate<F extends Fields>(
    statement: Query<F>,
    options?: { readonly wait?: true },
  ): Effect.Effect<Rows<F>, ReadError>;
  function evaluate<F extends Fields>(
    statement: Query<F>,
    options: { readonly wait: false },
  ): Effect.Effect<Pipeline.Evaluation<Rows<F>>, EngineError>;
  function evaluate<F extends Fields>(
    statement: Query<F>,
    options?: { readonly wait?: boolean },
  ): Effect.Effect<Rows<F> | Pipeline.Evaluation<Rows<F>>, ReadError>;

  function evaluate(
    statement: Pipeline.Statement,
    options?: { wait?: boolean },
  ): Effect.Effect<
    void | readonly unknown[] | Pipeline.Evaluation<void | readonly unknown[]>,
    ReadError
  > {
    const started = start(statement);
    return options?.wait === false ? started : Effect.flatten(started);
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
    register: Effect.fnUntraced(function* (plan, inboxes) {
      const impl = yield* backend.register(plan);

      for (const inbox of inboxes) {
        if (inbox.initial?.length) {
          yield* Effect.flatten(send(impl, inbox, inbox.initial, true));
        }
      }

      return {
        evaluate: makeEvaluate(impl, inboxes),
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
