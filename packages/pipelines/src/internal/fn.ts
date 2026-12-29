import type * as Arr from "effect/Array";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { Logical, type Procedure, type Retry, validateRetry } from "./execution/logicalCall.ts";
import {
  Execution,
  logicalCallId,
  type Measurement,
  physicalCallId,
  physicalCalls,
} from "./execution/physicalCall.ts";
import {
  type Evaluation,
  invoke,
  run as evaluate,
  Results,
  Suspended,
} from "./execution/replay.ts";
import {
  ExpressionTypeId,
  expression,
  type Expression,
  type KeyParts,
  from,
  count,
  eq,
  gt,
  sub,
  caseWhen,
  type Query,
} from "./query/query.ts";
import { project } from "./query/value.ts";
import { resolveResources, type Resources, type Requirement } from "./scheduling/resource.ts";
import { batchRpc, type PhysicalRpc, Rejected, response } from "./worker/protocol.ts";
import * as Worker from "./worker/worker.ts";

export { all } from "./execution/replay.ts";

type Key<I> = [I] extends [object] ? readonly Extract<keyof I, string>[] : never;

export const Requirements = Context.Reference<
  ExecutionOptions & {
    readonly deterministic: boolean;
    readonly resources?: readonly (Pick<Requirement<never>, "fields"> & { readonly key: string })[];
    readonly batch?:
      | {
          readonly maxSize: number;
          readonly maxWait: Duration.Input;
          readonly key?: readonly string[];
        }
      | undefined;
  }
>("@tractorbeam/pipelines/Fn/Requirements", {
  defaultValue: () => ({ deterministic: false }),
});

export type ExecutionOptions = {
  /** Set only when rerunning is safe and every input sharing a key gives the same value or typed failure. Defaults to false. */
  readonly deterministic?: boolean;
  readonly timeout?: Duration.Input;
};

/** Required by a handler that calls a function. Hosting that function beside it provides it. */
type CallId<N extends string> = `Fn/${N}`;

type Run<I, O, E, R> = (input: I) => Effect.Effect<O, E, R>;
type Single<I, O, E, R, Id extends string = string> = ExecutionOptions &
  Resources<I, Id> & {
    readonly batch?: never;
    readonly run: Run<I, O, E, R>;
  };
type Batched<I, O, E, R, Id extends string = string> = ExecutionOptions &
  Resources<I, Id> & {
    readonly batch: {
      readonly maxSize: number;
      readonly maxWait: Duration.Input;
      // Exact compatibility. TODO: Test soft prefix affinity among eligible batches without starving cold keys.
      readonly key?: Key<I>;
    };
    readonly run: Run<Arr.NonEmptyReadonlyArray<I>, readonly Result.Result<O, E>[], E, R>;
  };
export type Handler<I, O, E, R = never> = Single<I, O, E, R> | Batched<I, O, E, R>;

export const Operation = Symbol.for("@tractorbeam/pipelines/Fn/Operation");

export type Options<I extends Schema.Top, O extends Schema.Top, E extends Schema.Top> = {
  input: I;
  output: O;
  error?: E;
  /** How often the engine may try a logical call. Defaults to one attempt. */
  retry?: Retry;
  /** Change it to ask every question again, such as after switching to another model. */
  version?: string | number;
  [Operation]?: { readonly name: string; readonly config?: Schema.JsonObject };
  // Equal keys within this function must designate interchangeable inputs.
  // A projection selects input fields only. The version, operation and its configuration
  // always count.
  key?: "input" | Key<NoInfer<I["Type"]>>;
};

const MemoKey = Schema.String.pipe(Schema.brand("MemoKey"));

function status<O extends Schema.Top, E extends Schema.Top>(output: O, error: E) {
  return Schema.TaggedUnion({
    Queued: {},
    Running: {},
    Suspended: {},
    Retrying: {},
    Stopped: { reason: Schema.String },
    Indeterminate: {},
    Succeeded: { value: output },
    Failed: { error },
  });
}

export type Status<Output, Error> = ReturnType<
  typeof status<Schema.Schema<Output>, Schema.Schema<Error>>
>["Type"];

function historyTables<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  E extends Schema.Top,
>(name: N, input: I, output: O, error: E) {
  return {
    logicalCalls: {
      kind: "table",
      id: `@tractorbeam/pipelines/Fn/${name}/logicalCalls`,
      schema: Schema.Struct({
        logicalCallId,
        input,
        memoKey: MemoKey,
        status: status(output, error),
      }),
    },
    physicalCalls: physicalCalls(`@tractorbeam/pipelines/Fn/${name}/physicalCalls`, output, error),
    dependencies: {
      kind: "table",
      id: `@tractorbeam/pipelines/Fn/${name}/dependencies`,
      schema: Schema.Struct({
        parentLogicalCallId: logicalCallId,
        physicalCallId,
        childLogicalCallId: logicalCallId,
        functionId: Schema.String,
      }),
    },
  } as const;
}

type Batches<O extends Schema.Top, E extends Schema.Top> = Query<
  Pick<ReturnType<typeof physicalCalls<string, O, E>>["schema"]["fields"], "members">
>;

// A parent can resume in another physical call without spending another attempt.
function byAttempt<O extends Schema.Top, E extends Schema.Top>(batches: Batches<O, E>) {
  return from(batches)
    .unnest((batch) => ({ member: batch.members }))
    .groupBy(({ member }) => ({ logicalCallId: member.logicalCallId, attempt: member.attempt }))
    .aggregate(() => ({ physicalCalls: count() }));
}

/** One row of cumulative execution counts. */
export function profile<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  E extends Schema.Top,
>(fn: Fn<N, I, O, E>) {
  return summarize(
    from(fn.logicalCalls).select(({ status }) => ({ tag: status._tag })),
    from(fn.physicalCalls).select(({ members }) => ({ members })),
  );
}

export function summarize<O extends Schema.Top, E extends Schema.Top>(
  outcomes: Query<{ tag: Schema.Schema<string> }>,
  batches: Batches<O, E>,
) {
  const logical = from(outcomes).aggregate(({ tag }) => ({
    logicalCalls: count(),
    succeeded: count(caseWhen(eq(tag, "Succeeded"), 1).else(null)),
    failed: count(caseWhen(eq(tag, "Failed"), 1).else(null)),
  }));

  const totals = from(byAttempt(batches)).aggregate(({ attempt }) => ({
    attempts: count(),
    retries: count(caseWhen(gt(attempt, 1), 1).else(null)),
  }));

  const starts = from(batches).aggregate(() => ({ physicalCalls: count() }));

  return from(logical)
    .crossJoin(starts)
    .crossJoin(totals)
    .select(({ left, right }) => ({
      logicalCalls: left.left.logicalCalls,
      succeeded: left.left.succeeded,
      failed: left.left.failed,
      other: sub(sub(left.left.logicalCalls, left.left.succeeded), left.left.failed),
      physicalCalls: left.right.physicalCalls,
      attempts: right.attempts,
      retries: right.retries,
    }));
}

function replayRpc<N extends string, I extends Schema.Top, O, E>(
  name: N,
  fn: { input: I; output: Schema.Schema<O>; error: Schema.Schema<E> },
  measurement: Schema.Codec<Measurement> = Schema.Never,
) {
  const rpc = batchRpc(name, fn);

  const replies = Schema.Array(
    Schema.Union([rpc.successSchema.members[0].fields.replies.value, Suspended]),
  );

  return rpc
    .setPayload({ ...rpc.payloadSchema.fields, results: Schema.optional(Results) })
    .setSuccess(response(replies, measurement));
}

interface Contract<
  N extends string = string,
  I extends Schema.Top = Schema.Top,
  O extends Schema.Top = Schema.Top,
  E extends Schema.Top = Schema.Top,
> {
  readonly id: N;
  readonly input: I;
  readonly output: O;
  readonly error: E;
  readonly [Operation]: Options<I, O, E>[typeof Operation];
  readonly version: string | number | undefined;
  readonly key: "input" | readonly string[] | undefined;
}

export interface Logical extends Contract, Procedure {
  readonly logicalCalls: { id: string; schema: Schema.Top };
  readonly physicalCalls: { id: string; schema: Schema.Top };
  readonly dependencies: { id: string; schema: Schema.Top };
}

export function keyParts(fn: Logical): KeyParts {
  const { name = null, config = null } = fn[Operation] ?? {};

  return {
    prefix: [fn.id, fn.version ?? null, name, config],
    ...(Array.isArray(fn.key) && { fields: fn.key }),
  };
}

export interface Fn<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  E extends Schema.Top,
>
  extends Contract<N, I, O, E>, ReturnType<typeof historyTables<N, I, O, E>> {
  /** Calling a child can replay the enclosing handler. Keep direct I/O in leaf functions. */
  (input: I["Type"]): Effect.Effect<O["Type"], E["Type"], Evaluation | CallId<N>>;
  readonly [Logical]: Logical;
  readonly [Worker.RpcId]: ReturnType<typeof replayRpc<N, I, O["Type"], E["Type"]>>;
  readonly toLayer: ToLayer<N, I, O, E>;
  readonly key: "input" | Key<I["Type"]> | undefined;
  readonly memoKey: <R extends string>(
    arg: Expression<I["Type"], R>,
  ) => Expression<typeof MemoKey.Type, R, typeof MemoKey>;
  readonly call: <R extends string>(arg: Expression<I["Type"], R>) => Expression<O["Type"], R, O>;
}

export type Implementation<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  E extends Schema.Top,
  R,
  Id extends string = string,
  Replays extends boolean = boolean,
> = Worker.HandlerLayer<
  Fn<N, I, O, E>,
  Replays extends true
    ? Fn<N, I, O, E>[typeof Worker.RpcId]
    : ReturnType<typeof batchRpc<N, I, O["Type"], E["Type"]>>,
  R,
  Id
>;

// The SDK supplies the replay itself. Calls to other functions stay in the requirements.
type Provided<R> = Exclude<R, Evaluation>;

interface ToLayer<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  E extends Schema.Top,
> {
  <R>(
    implementation: Run<I["Type"], O["Type"], E["Type"], R>,
  ): Implementation<N, I, O, E, Provided<R>, never, true>;
  <R, Id extends string = never>(
    implementation: Batched<I["Type"], O["Type"], E["Type"], R, Id>,
  ): Implementation<N, I, O, E, R, NoInfer<Id>, false>;
  <R, Id extends string = never>(
    implementation: Single<I["Type"], O["Type"], E["Type"], R, Id>,
  ): Implementation<N, I, O, E, Provided<R>, NoInfer<Id>, true>;
  <R>(implementation: Handler<I["Type"], O["Type"], E["Type"], R>): Implementation<N, I, O, E, R>;
}

export type Any = Worker.Member<{ readonly [Logical]: Logical }>;

const executeBatch = Effect.fnUntraced(function* <I, O, E, R>(
  handler: Handler<I, O, E, R>,
  {
    inputs,
    results,
    ...execution
  }: Execution["Service"] & {
    readonly results?: typeof Results.Type | undefined;
    readonly inputs: Arr.NonEmptyReadonlyArray<I>;
  },
) {
  const limit = handler.batch?.maxSize ?? 1;

  if (
    (handler.batch && results !== undefined) ||
    !Number.isSafeInteger(limit) ||
    inputs.length < 1 ||
    inputs.length > limit ||
    execution.members.length !== inputs.length ||
    new Set(execution.members.map(({ logicalCallId }) => logicalCallId)).size !== inputs.length
  ) {
    return yield* Rejected.make({ reason: "InvalidBatch" });
  }

  const key = handler.batch?.key;

  if (key && inputs.length > 1) {
    const group = project(inputs[0], key);

    if (inputs.slice(1).some((input) => !Equal.equals(group, project(input, key)))) {
      return yield* Rejected.make({ reason: "InvalidBatch" });
    }
  }

  // The engine chooses the batch. A worker must never split, reorder or
  // wait for additional inputs.
  let run: Effect.Effect<readonly (Result.Result<O, E> | typeof Suspended.Type)[], E, R>;

  if (handler.batch) {
    run = handler.run(inputs);
  } else {
    run = Effect.map(
      evaluate(handler.run(inputs[0]), execution.physicalCallId, results),
      (reply) => [reply],
    );
  }

  const outcome = yield* run.pipe(Effect.provideService(Execution, execution), Effect.result);

  if (Result.isFailure(outcome)) {
    return inputs.map(() => Result.fail(outcome.failure));
  }

  if (outcome.success.length !== inputs.length) {
    return yield* Rejected.make({ reason: "WrongResultCount" });
  }

  return outcome.success;
});

function declare<N extends string, S extends Schema.Top, O extends Schema.Top, E>(
  name: N,
  options: Options<S, O, Schema.Schema<E>>,
): Fn<N, S, O, Schema.Schema<E>> {
  type I = S["Type"];
  const { input, output, key, version, retry = { maxAttempts: 1 }, error = Schema.Never } = options;
  validateRetry(name, retry);

  const call = <R extends string>(arg: Expression<I, R>) =>
    expression<O, R>(output, {
      call: name,
      argument: arg[ExpressionTypeId].node,
    });

  const contract = {
    id: name,
    input,
    output,
    error,
    [Operation]: options[Operation],
    version,
    ...historyTables(name, input, output, error),
    key,
  };

  const logical: Logical = {
    ...contract,
    kind: "Function",
    input: Schema.toType(input),
    status: status(Schema.toType(output), Schema.toType(error)),
    retry,
  };

  const definition: Fn<N, S, O, Schema.Schema<E>> = Object.assign(
    invoke<I, O["Type"], E, CallId<N>>(name, input, output, error),
    contract,
    {
      [Logical]: logical,
      memoKey: <R extends string>(arg: Expression<I, R>) =>
        expression<typeof MemoKey, R>(MemoKey, {
          memoKey: name,
          argument: arg[ExpressionTypeId].node,
        }),
      call,
      [Worker.RpcId]: replayRpc(name, contract),
      toLayer,
    },
  );

  function toLayer<R>(
    implementation: Run<I, O["Type"], E, R>,
  ): Implementation<N, S, O, Schema.Schema<E>, Provided<R>, never, true>;
  function toLayer<R, Id extends string>(
    implementation: Batched<I, O["Type"], E, R, Id>,
  ): Implementation<N, S, O, Schema.Schema<E>, R, Id, false>;
  function toLayer<R, Id extends string>(
    implementation: Single<I, O["Type"], E, R, Id>,
  ): Implementation<N, S, O, Schema.Schema<E>, Provided<R>, Id, true>;
  function toLayer<R, Id extends string>(
    implementation: Handler<I, O["Type"], E, R>,
  ): Implementation<N, S, O, Schema.Schema<E>, R, Id>;

  function toLayer<R>(implementation: Run<I, O["Type"], E, R> | Handler<I, O["Type"], E, R>) {
    const handler = typeof implementation === "function" ? { run: implementation } : implementation;

    // TODO: Compare Modal parameterized classes and enter/exit hooks with Effect LayerMap,
    // scoped acquisition and idle teardown. Separate warm-worker placement from local reuse.
    // Inline definitions also contain schemas and run. Only physical options
    // travel with the procedure so planning never constructs a customer layer.
    const { deterministic = false, batch, timeout } = handler;
    const resources = resolveResources(input, handler.resources);

    const measurement = Schema.toType(
      Schema.Union(
        resources.map(({ resource }) =>
          Schema.Struct({
            resource: Schema.Literal(resource.name),
            amount: resource.usage.schema.fields.amount,
          }),
        ),
      ),
    );

    const rpc: PhysicalRpc<N, S, O["Type"], E> = (
      batch ? batchRpc(name, contract, measurement) : replayRpc(name, contract, measurement)
    ).annotate(Requirements, {
      deterministic,
      batch,
      ...(resources.length > 0 && {
        resources: resources.map(({ resource, fields }) => ({ key: resource.key, fields })),
      }),
      ...(timeout !== undefined && { timeout }),
    });

    return Worker.handlerLayer(definition, rpc, { replays: !batch, resources }, (assignment) =>
      executeBatch(handler, assignment),
    );
  }

  return definition;
}

export function make<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  R,
  E extends Schema.Top = typeof Schema.Never,
  Id extends string = never,
>(
  name: N,
  options: Options<I, O, E> & Batched<I["Type"], O["Type"], NoInfer<E["Type"]>, R, Id>,
): Fn<N, I, O, E> & { readonly Live: Implementation<N, I, O, E, R, Id, false> };
export function make<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  R,
  E extends Schema.Top = typeof Schema.Never,
  Id extends string = never,
>(
  name: N,
  options: Options<I, O, E> & Single<I["Type"], O["Type"], NoInfer<E["Type"]>, R, Id>,
): Fn<N, I, O, E> & { readonly Live: Implementation<N, I, O, E, Provided<R>, Id, true> };
export function make<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  E extends Schema.Top = typeof Schema.Never,
>(
  name: N,
  options: Options<I, O, E> & {
    run?: never;
    batch?: never;
  },
): Fn<N, I, O, E>;

export function make<N extends string, I extends Schema.Top, O extends Schema.Top, R, E>(
  name: N,
  options: Options<I, O, Schema.Schema<E>> &
    (Handler<I["Type"], O["Type"], E, R> | { run?: never }),
) {
  const fn = declare(name, options);

  if (!options.run) {
    return fn;
  }

  return Object.assign(fn, { Live: fn.toLayer(options) });
}
