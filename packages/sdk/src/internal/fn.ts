import type * as Arr from "effect/Array";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { type Evaluation, invoke } from "./evaluation.ts";
import * as Procedure from "./procedure.ts";
import { ExpressionTypeId, expression, type Expression } from "./query.ts";
import type { Requirement } from "./resource.ts";
import type { PhysicalRpc } from "./workerProtocol.ts";

export { all } from "./evaluation.ts";

type Key<I> = [I] extends [object] ? readonly Extract<keyof I, string>[] : never;

export const Requirements = Context.Reference<
  ExecutionOptions & {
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
>("@tractorbeam/sdk/Fn/Requirements", { defaultValue: () => ({ deterministic: false }) });

export type ExecutionOptions = {
  /** Set only when rerunning is safe and every input sharing a key gives the same value or typed failure. Defaults to false. */
  readonly deterministic?: boolean;
  readonly timeout?: Duration.Input;
  // TODO: Explore serializing Effect Schedule for durable retries. Keep policies data-only for now.
  readonly retry?: {
    readonly maxAttempts: number;
    readonly initialDelay?: Duration.Input;
    readonly maxDelay?: Duration.Input;
    readonly multiplier?: number;
  };
};

export function validateRetry(name: string, retry: NonNullable<ExecutionOptions["retry"]>) {
  if (!Number.isSafeInteger(retry.maxAttempts) || retry.maxAttempts < 1) {
    throw new RangeError(`${name}: retry.maxAttempts must be a positive integer`);
  }

  if (
    retry.multiplier !== undefined &&
    (!Number.isFinite(retry.multiplier) || retry.multiplier <= 0)
  ) {
    throw new RangeError(`${name}: retry.multiplier must be positive and finite`);
  }
}

type Run<I, O, E, R> = (input: I) => Effect.Effect<O, E, R>;
export const Resources = Symbol.for("@tractorbeam/sdk/Fn/Resources");
type Resources<I, Id extends string> = {
  readonly [Resources]?: readonly Requirement<NoInfer<I>, Id>[];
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
    Indeterminate: {},
    Succeeded: { value: output },
    Failed: { error },
  });
}

export type Status<Output, Error> = ReturnType<
  typeof status<Schema.Schema<Output>, Schema.Schema<Error>>
>["Type"];

const logicalCallId = Schema.String.check(Schema.isUUID(4));
const physicalCallId = Schema.String.check(Schema.isUUID(4));

export function physicalCalls<const Id extends string, O extends Schema.Top, E extends Schema.Top>(
  id: Id,
  output: O,
  error: E,
) {
  return {
    kind: "table",
    id,
    schema: Schema.Struct({
      physicalCallId,
      status: Schema.Literals(["running", "completed", "indeterminate"]),
      authorizedAt: Schema.DateTimeUtc,
      completedAt: Schema.Option(Schema.DateTimeUtc),
      calls: Schema.NonEmptyArray(
        Schema.Struct({
          logicalCallId,
          attempt: Schema.Int,
          result: Schema.Option(Schema.Result(output, error)),
        }),
      ),
    }),
  } as const;
}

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

export interface Logical extends Contract {
  readonly logicalCalls: { id: string; schema: Schema.Top };
  readonly physicalCalls: { id: string; schema: Schema.Top };
  readonly dependencies: { id: string; schema: Schema.Top };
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
  readonly [Procedure.RpcId]: PhysicalRpc<N, I, O["Type"], E["Type"]>;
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
> = Bound<N, I, O, E, R, string>;

type Bound<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  E extends Schema.Top,
  R,
  Id extends string,
> = Procedure.Implementation<Fn<N, I, O, E>, PhysicalRpc<N, I, O["Type"], E["Type"]>, R, Id>;

export interface ToLayer<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  E extends Schema.Top,
> {
  <R>(
    implementation: Run<I["Type"], O["Type"], E["Type"], R>,
  ): Bound<N, I, O, E, Exclude<R, Evaluation>, never>;
  <R, Id extends string = never>(
    implementation: Batched<I["Type"], O["Type"], E["Type"], R, Id>,
  ): Bound<N, I, O, E, R, Id>;
  <R, Id extends string = never>(
    implementation: Single<I["Type"], O["Type"], E["Type"], R, Id>,
  ): Bound<N, I, O, E, Exclude<R, Evaluation>, Id>;
  <R>(implementation: Handler<I["Type"], O["Type"], E["Type"], R>): Implementation<N, I, O, E, R>;
}

export type Any = Procedure.Member<Logical>;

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

  const definition: Fn<N, S, O, Schema.Schema<E>> = Object.assign(
    invoke<I, O["Type"], E>(name, input, output, error),
    {
      id: name,
      input,
      output,
      error,
      [Operation]: options[Operation],
      ...relations(name, input, output, error),
      key,
      memoKey: <R extends string>(arg: Expression<I, R>) =>
        expression(arg[ExpressionTypeId].relation, MemoKey, {
          memoKey: name,
          argument: arg[ExpressionTypeId].node,
        }),
      call,
      [Procedure.RpcId]: Procedure.procedure(name, { input, output, error }),
      toLayer,
    },
  );

  function toLayer<R>(
    implementation: Run<I, O["Type"], E, R>,
  ): Bound<N, S, O, Schema.Schema<E>, Exclude<R, Evaluation>, never>;
  function toLayer<R, Id extends string>(
    implementation: Single<I, O["Type"], E, R, Id> | Batched<I, O["Type"], E, R, Id>,
  ): Bound<N, S, O, Schema.Schema<E>, R, Id>;

  function toLayer<R>(implementation: Run<I, O["Type"], E, R> | Handler<I, O["Type"], E, R>) {
    const handler = typeof implementation === "function" ? { run: implementation } : implementation;

    // TODO: Compare Modal parameterized classes and enter/exit hooks with Effect LayerMap,
    // scoped acquisition and idle teardown. Separate warm-worker placement from local reuse.
    // Inline definitions also contain schemas and run. Only physical options
    // travel with the procedure so planning never constructs a customer layer.
    const { deterministic = false, batch, timeout, retry, [Resources]: resources } = handler;

    if (retry) {
      validateRetry(name, retry);
    }

    const rpc = definition[Procedure.RpcId].annotate(Requirements, {
      deterministic,
      batch,
      ...(resources && { resources: resources.map(({ key, fields }) => ({ key, fields })) }),
      ...(timeout !== undefined && { timeout }),
      ...(retry && { retry }),
    });

    return Procedure.toLayer(
      definition,
      rpc,
      handler,
      Effect.forEach(resources ?? [], (resource) => resource.setup, { concurrency: 1 }),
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
): Fn<N, I, O, E> & { readonly Live: Bound<N, I, O, E, R, Id> };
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
  readonly Live: Bound<N, I, O, E, Exclude<R, Evaluation>, Id>;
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
