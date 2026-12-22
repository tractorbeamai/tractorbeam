import type * as Arr from "effect/Array";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Result from "effect/Result";
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { Execution } from "../Execution.ts";
import { type Evaluation, invoke, run as evaluate } from "./evaluation.ts";
import { logicalCallId, physicalCallId, physicalCalls } from "./physicalCall.ts";
import { ExpressionTypeId, expression, type Expression } from "./query.ts";
import type { Requirement } from "./resource.ts";
import { validateRetry, type Retry } from "./retry.ts";
import { project } from "./value.ts";
import {
  RpcId,
  Resources,
  type HandlerLayer,
  type Member,
  executionFields,
  handler as rpcHandler,
  Rejected,
  Results,
  Suspended,
} from "./workerProtocol.ts";

export { all } from "./evaluation.ts";

type Key<I> = [I] extends [object] ? readonly Extract<keyof I, string>[] : never;

export const Requirements = Context.Reference<
  ExecutionOptions & {
    readonly retry: Retry;
    readonly deterministic: boolean;
    readonly resources?: readonly Pick<Requirement<never>, "key" | "fields">[];
    readonly batch?:
      | {
          readonly maxSize: number;
          readonly maxWait: Duration.Input;
          readonly key?: readonly string[];
        }
      | undefined;
  }
>("@tractorbeam/sdk/Fn/Requirements", {
  defaultValue: () => ({ deterministic: false, retry: defaultRetry }),
});

const defaultRetry = { maxAttempts: 1 };

export type ExecutionOptions = {
  /** Set only when rerunning is safe and every input sharing a key gives the same value or typed failure. Defaults to false. */
  readonly deterministic?: boolean;
  readonly timeout?: Duration.Input;
  readonly retry?: Retry;
};

type Run<I, O, E, R> = (input: I) => Effect.Effect<O, E, R>;
type Resources<I, Id extends string> = {
  readonly resources?: readonly Requirement<NoInfer<I>, Id>[];
};
type Single<I, O, E, R, Id extends string = string> = ExecutionOptions &
  Resources<I, Id> & { readonly batch?: never; readonly run: Run<I, O, E, R> };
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

export const Operation = Symbol.for("@tractorbeam/sdk/Fn/Operation");

export type Options<I extends Schema.Top, O extends Schema.Top, E extends Schema.Top> = {
  input: I;
  output: O;
  error?: E;
  [Operation]?: { readonly name: string; readonly config?: Schema.JsonObject };
  // Equal keys within this function must designate interchangeable inputs.
  // Explicit keys omit static configuration. An empty projection gives one key for all rows.
  key?: "input" | Key<NoInfer<I["Type"]>>;
};

const MemoKey = Schema.String.pipe(Schema.brand("MemoKey"));

export function status<O extends Schema.Top, E extends Schema.Top>(output: O, error: E) {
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

function relations<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  E extends Schema.Top,
>(name: N, input: I, output: O, error: E) {
  return {
    logicalCalls: {
      kind: "table",
      id: `@tractorbeam/sdk/Fn/${name}/logicalCalls`,
      schema: Schema.Struct({
        logicalCallId,
        input,
        memoKey: MemoKey,
        status: status(output, error),
      }),
    },
    physicalCalls: physicalCalls(`@tractorbeam/sdk/Fn/${name}/physicalCalls`, output, error),
    dependencies: {
      kind: "table",
      id: `@tractorbeam/sdk/Fn/${name}/dependencies`,
      schema: Schema.Struct({
        parentLogicalCallId: logicalCallId,
        physicalCallId,
        childLogicalCallId: logicalCallId,
        functionId: Schema.String,
      }),
    },
  } as const;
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
  readonly key: "input" | readonly string[] | undefined;
}

export const Logical = Symbol.for("@tractorbeam/sdk/Fn/Logical");
export interface Logical extends Contract {
  readonly logicalCalls: { id: string; schema: Schema.Top };
  readonly physicalCalls: { id: string; schema: Schema.Top };
  readonly dependencies: { id: string; schema: Schema.Top };
}

// What a memo key covers: `prefix`, then the named input fields or the whole input.
export type KeyParts = {
  readonly prefix: readonly Schema.Json[];
  readonly fields?: readonly string[];
};

export function keyParts(fn: Logical): KeyParts {
  const operation = fn[Operation];

  if (fn.key === undefined && operation) {
    return { prefix: [fn.id, operation.name, operation.config ?? null] };
  }

  return { prefix: [fn.id], ...(Array.isArray(fn.key) && { fields: fn.key }) };
}

export interface Fn<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  E extends Schema.Top,
>
  extends Contract<N, I, O, E>, ReturnType<typeof relations<N, I, O, E>> {
  /** Calling a child can replay the enclosing handler. Keep direct I/O in leaf functions. */
  (input: I["Type"]): Effect.Effect<O["Type"], E["Type"], Evaluation>;
  readonly [Logical]: Logical;
  readonly [RpcId]: ReturnType<typeof singleRpc<N, I, O["Type"], E["Type"]>>;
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
  Batch extends boolean = boolean,
> = HandlerLayer<
  Fn<N, I, O, E>,
  Batch extends true
    ? ReturnType<typeof batchRpc<N, I, O["Type"], E["Type"]>>
    : Fn<N, I, O, E>[typeof RpcId],
  Exclude<R, Execution>,
  Id
>;

interface ToLayer<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  E extends Schema.Top,
> {
  <R>(
    implementation: Run<I["Type"], O["Type"], E["Type"], R>,
  ): Implementation<N, I, O, E, Exclude<R, Evaluation>, never, false>;
  <R, Id extends string = never>(
    implementation: Batched<I["Type"], O["Type"], E["Type"], R, Id>,
  ): Implementation<N, I, O, E, R, NoInfer<Id>, true>;
  <R, Id extends string = never>(
    implementation: Single<I["Type"], O["Type"], E["Type"], R, Id>,
  ): Implementation<N, I, O, E, Exclude<R, Evaluation>, NoInfer<Id>, false>;
  <R>(implementation: Handler<I["Type"], O["Type"], E["Type"], R>): Implementation<N, I, O, E, R>;
}

export type Any = Member<Logical & { readonly [Logical]: Logical }>;

function declare<N extends string, S extends Schema.Top, O extends Schema.Top, E>(
  name: N,
  options: Options<S, O, Schema.Schema<E>>,
): Fn<N, S, O, Schema.Schema<E>> {
  type I = S["Type"];
  const { input, output, key, error = Schema.Never } = options;

  const call = <R extends string>(arg: Expression<I, R>) =>
    expression(arg[ExpressionTypeId].relation, output, {
      call: name,
      argument: arg[ExpressionTypeId].node,
    });

  const logical = {
    id: name,
    input,
    output,
    error,
    [Operation]: options[Operation],
    ...relations(name, input, output, error),
    key,
  };

  const definition: Fn<N, S, O, Schema.Schema<E>> = Object.assign(
    invoke<I, O["Type"], E>(name, input, output, error),
    logical,
    {
      [Logical]: logical,
      memoKey: <R extends string>(arg: Expression<I, R>) =>
        expression(arg[ExpressionTypeId].relation, MemoKey, {
          memoKey: name,
          argument: arg[ExpressionTypeId].node,
        }),
      call,
      [RpcId]: singleRpc(name, logical),
      toLayer,
    },
  );

  function toLayer<R>(
    implementation: Run<I, O["Type"], E, R>,
  ): Implementation<N, S, O, Schema.Schema<E>, Exclude<R, Evaluation>, never, false>;
  function toLayer<R, Id extends string>(
    implementation: Single<I, O["Type"], E, R, Id>,
  ): Implementation<N, S, O, Schema.Schema<E>, Exclude<R, Evaluation>, Id, false>;
  function toLayer<R, Id extends string>(
    implementation: Batched<I, O["Type"], E, R, Id>,
  ): Implementation<N, S, O, Schema.Schema<E>, R, Id, true>;
  function toLayer<R, Id extends string>(
    implementation: Single<I, O["Type"], E, R, Id> | Batched<I, O["Type"], E, R, Id>,
  ): Implementation<N, S, O, Schema.Schema<E>, R, Id>;

  function toLayer<R>(
    implementation: Run<I, O["Type"], E, R> | Handler<I, O["Type"], E, R>,
  ): Implementation<N, S, O, Schema.Schema<E>, R> {
    const handler = typeof implementation === "function" ? { run: implementation } : implementation;

    // TODO: Compare Modal parameterized classes and enter/exit hooks with Effect LayerMap,
    // scoped acquisition and idle teardown. Separate warm-worker placement from local reuse.
    // Inline definitions also contain schemas and run. Only physical options
    // travel with the procedure so planning never constructs a customer layer.
    const { deterministic = false, batch, timeout, retry, resources } = handler;

    if (retry) {
      validateRetry(name, retry);
    }

    const rpc = (batch ? batchRpc(name, logical) : definition[RpcId]).annotate(Requirements, {
      deterministic,
      batch,
      ...(resources && { resources: resources.map(({ key, fields }) => ({ key, fields })) }),
      ...(timeout !== undefined && { timeout }),
      retry: retry ?? defaultRetry,
    });

    return Object.assign(
      rpcHandler(rpc, (assignment) => Effect.scoped(executeBatch(handler, assignment))),
      {
        definition,
        [RpcId]: rpc,
        [Resources]: resources ?? [],
      },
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
): Fn<N, I, O, E> & { readonly Live: Implementation<N, I, O, E, R, Id, true> };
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
): Fn<N, I, O, E> & {
  readonly Live: Implementation<N, I, O, E, Exclude<R, Evaluation>, Id, false>;
};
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

function batchRpc<const N extends string, I extends Schema.Top, O, E>(
  name: N,
  fn: {
    input: I;
    output: Schema.Schema<O>;
    error: Schema.Schema<E>;
  },
) {
  return Rpc.make(name, {
    payload: {
      ...executionFields,
      results: Schema.optionalKey(Schema.Never),
      inputs: fn.input.pipe(Schema.toType, Schema.NonEmptyArray),
    },
    success: Schema.Array(Schema.Result(Schema.toType(fn.output), Schema.toType(fn.error))),
    error: Rejected,
  });
}

function singleRpc<N extends string, I extends Schema.Top, O, E>(
  name: N,
  fn: { input: I; output: Schema.Schema<O>; error: Schema.Schema<E> },
) {
  const rpc = batchRpc(name, fn);
  return rpc
    .setPayload({ ...rpc.payloadSchema.fields, results: Schema.optional(Results) })
    .setSuccess(Schema.Array(Schema.Union([rpc.successSchema.value, Suspended])));
}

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
    execution.attempts.length !== inputs.length ||
    new Set(execution.attempts.map(({ logicalCallId }) => logicalCallId)).size !== inputs.length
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
  const run: Effect.Effect<readonly (Result.Result<O, E> | typeof Suspended.Type)[], E, R> =
    handler.batch
      ? handler.run(inputs)
      : Effect.map(evaluate(handler.run(inputs[0]), execution.physicalCallId, results), (value) => [
          value,
        ]);

  const outcome = yield* run.pipe(Effect.provideService(Execution, execution), Effect.result);

  if (Result.isFailure(outcome)) {
    return inputs.map(() => Result.fail(outcome.failure));
  }

  if (outcome.success.length !== inputs.length) {
    return yield* Rejected.make({ reason: "WrongResultCount" });
  }

  return outcome.success;
});
