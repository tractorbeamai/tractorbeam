import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Inspectable from "effect/Inspectable";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { Any as Inbox, Insert } from "../Inbox.ts";
import { Change, type Fields, type Query } from "./query/query.ts";
import type * as Pipeline from "./registration/pipeline.ts";

/** The engine can't accept a declaration, row or query, or can't compute what follows from it. */
class Invalid extends Schema.TaggedError<Invalid>("@tractorbeam/pipelines/PipelineEngine/Invalid")(
  "Invalid",
  { cause: Schema.Defect() },
) {}

/** Waiting needs a logical call that won't run again until the pipeline is reopened. */
export class Stopped extends Schema.TaggedError<Stopped>(
  "@tractorbeam/pipelines/PipelineEngine/Stopped",
)("Stopped", {
  functionId: Schema.String,
  logicalCallId: Schema.String,
  // The same text as the logical call's `status.reason`.
  reason: Schema.String,
}) {
  override get message() {
    return `${this.functionId} stopped: ${this.reason}`;
  }
}

/** Storage failed, or the engine ended. */
class Unavailable extends Schema.TaggedError<Unavailable>(
  "@tractorbeam/pipelines/PipelineEngine/Unavailable",
)("Unavailable", { cause: Schema.Defect() }) {}

export class EngineError extends Schema.TaggedError<EngineError>(
  "@tractorbeam/pipelines/PipelineEngine/EngineError",
)("EngineError", { reason: Schema.Union([Invalid, Stopped, Unavailable]) }) {
  static invalid(this: void, cause: unknown) {
    return EngineError.make({ reason: Invalid.make({ cause }) });
  }

  static unavailable(this: void, cause: unknown) {
    return EngineError.make({ reason: Unavailable.make({ cause }) });
  }

  // Never wraps an EngineError in another.
  static from(this: void, error: unknown): EngineError {
    if (Schema.is(EngineError)(error)) {
      return error;
    }

    if (Predicate.isTagged(error, "StorageError")) {
      return EngineError.unavailable(error);
    }

    // The caller knows which view it read, so keep only what went wrong.
    const view = Predicate.isTagged(error, "ViewError") && Predicate.hasProperty(error, "cause");
    return EngineError.invalid(view ? error.cause : error);
  }

  static refail<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, EngineError, R> {
    return Effect.mapError(effect, EngineError.from);
  }

  override get cause(): unknown {
    return Predicate.isTagged(this.reason, "Stopped") ? this.reason : this.reason.cause;
  }

  override get message(): string {
    return Predicate.isTagged(this.reason, "Stopped")
      ? this.reason.message
      : `${this.reason._tag}: ${Inspectable.toStringUnknown(this.reason.cause, 0)}`;
  }
}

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
    catch: (cause) => EngineError.invalid(cause),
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
        : Effect.fail(EngineError.invalid(`Unknown inbox: ${statement.inbox}`));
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
 * shapes; the backend must bind them to the authorized pipeline and requested
 * query.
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
        snapshot: (view) => {
          const decode = view.schema.pipe(Schema.toType, Schema.Array, Schema.decodeUnknownEffect);

          return Effect.flatMap(impl.snapshot(view.id), decode);
        },
        subscribe: (view) => {
          const decode = view.schema.pipe(Change, Schema.Array, Schema.decodeUnknownEffect);
          return impl.subscribe(view.id).pipe(Stream.mapEffect((changes) => decode(changes)));
        },
      } satisfies Pipeline.Service;
    }),
  });
