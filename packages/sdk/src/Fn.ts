import type * as Arr from "effect/Array";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import type * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { type Evaluation, invoke } from "./internal/evaluation.ts";
import * as Procedure from "./internal/procedure.ts";
import { ExpressionTypeId, expression, type Expression } from "./Query.ts";
import type { Requirement } from "./Resource.ts";
import type { PhysicalRpc } from "./WorkerProtocol.ts";

export { all } from "./internal/evaluation.ts";

type Key<I> = [I] extends [object] ? readonly Extract<keyof I, string>[] : never;

// Recomputable promises the same value or typed failure for every representative
// of a key. The engine may discard execution progress and derive it again.
export const Requirements = Context.Reference<
  Execution & {
    readonly resources?: readonly Requirement<never>[];
    readonly batch?:
      | {
          readonly maxSize: number;
          readonly maxWait: Duration.Input;
          readonly key?: readonly string[];
        }
      | undefined;
  }
>("@tractorbeam/sdk/Fn/Requirements", { defaultValue: () => ({ execution: "durable" }) });

export type Execution = {
  readonly execution?: "durable" | "recomputable";
  readonly timeout?: Duration.Input;
  // TODO: Explore serializing Effect Schedule for durable retries. Keep policies data-only for now.
  readonly retry?: {
    readonly maxAttempts: number;
    readonly initialDelay?: Duration.Input;
    readonly maxDelay?: Duration.Input;
    readonly multiplier?: number;
  };
};

type Run<I, O, E, R> = (input: I) => Effect.Effect<O, E, R>;
type Resources<I, Id extends string> = {
  readonly resources?: readonly Requirement<NoInfer<I>, Id>[];
};
type Scheduled<Id extends string> = { readonly rpc: { readonly resourceIds?: Id } };
type Single<I, O, E, R, Id extends string = string> = Execution &
  Resources<I, Id> & { readonly batch?: never; readonly run: Run<I, O, E, R> };
type Batched<I, O, E, R, Id extends string = string> = Execution &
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

export type Options<I extends Schema.Top, O extends Schema.Top, E extends Schema.Top> = {
  input: I;
  output: O;
  error?: E;
  _tag?: string;
  config?: Schema.JsonObject;
  // Equal keys within this function must designate interchangeable inputs.
  // Explicit keys omit static configuration. An empty projection gives one key for all rows.
  key?: "input" | Key<NoInfer<I["Type"]>>;
  // Active demand always shares work. False retires the outcome at zero demand.
  memo?: boolean;
};

const MemoKey = Schema.String.pipe(Schema.brand("MemoKey"));

function relations<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  E extends Schema.Top,
>(name: N, input: I, output: O, error: E) {
  const outcome = Schema.Option(Schema.Result(output, error));
  const logicalCallId = Schema.String.check(Schema.isUUID(4));
  const physicalCallId = Schema.String.check(Schema.isUUID(4));
  return {
    outcome,
    logicalCalls: {
      kind: "table",
      id: `@tractorbeam/sdk/Fn/${name}/logicalCalls`,
      schema: Schema.Struct({
        logicalCallId,
        input,
        memoKey: MemoKey,
        isEligibleMemoTarget: Schema.Boolean,
        // TODO: Merge status and outcome into one tagged column once Query can
        // filter and narrow tagged unions. Today outcome is Some exactly when
        // status is succeeded or failed.
        status: Schema.Literals([
          "queued",
          "running",
          "suspended",
          "retrying",
          "succeeded",
          "failed",
          "indeterminate",
        ]),
        outcome,
      }),
    },
    physicalCalls: {
      kind: "table",
      id: `@tractorbeam/sdk/Fn/${name}/physicalCalls`,
      schema: Schema.Struct({
        physicalCallId,
        status: Schema.Literals(["running", "completed", "indeterminate"]),
        authorizedAt: Schema.DateTimeUtc,
        completedAt: Schema.Option(Schema.DateTimeUtc),
      }),
    },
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
    attempts: {
      kind: "table",
      id: `@tractorbeam/sdk/Fn/${name}/attempts`,
      schema: Schema.Struct({
        logicalCallId,
        physicalCallId,
        attempt: Schema.Int,
        result: outcome,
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
  readonly _tag: string;
  readonly config?: Schema.JsonObject;
  readonly key: "input" | readonly string[] | undefined;
  readonly memo: boolean;
}

export interface Logical extends Contract {
  readonly logicalCalls: { id: string; schema: Schema.Top };
  readonly physicalCalls: { id: string; schema: Schema.Top };
  readonly dependencies: { id: string; schema: Schema.Top };
  readonly attempts: { id: string; schema: Schema.Top };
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
  readonly rpc: PhysicalRpc<N, I, O["Type"], E["Type"]>;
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
> = Procedure.Implementation<Fn<N, I, O, E>, PhysicalRpc<N, I, O["Type"], E["Type"]>, R>;

export interface ToLayer<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  E extends Schema.Top,
> {
  <R>(
    implementation: Run<I["Type"], O["Type"], E["Type"], R>,
  ): Implementation<N, I, O, E, Exclude<R, Evaluation>> & Scheduled<never>;
  <R, Id extends string = never>(
    implementation: Batched<I["Type"], O["Type"], E["Type"], R, Id>,
  ): Implementation<N, I, O, E, R> & Scheduled<Id>;
  <R, Id extends string = never>(
    implementation: Single<I["Type"], O["Type"], E["Type"], R, Id>,
  ): Implementation<N, I, O, E, Exclude<R, Evaluation>> & Scheduled<Id>;
  <R>(implementation: Handler<I["Type"], O["Type"], E["Type"], R>): Implementation<N, I, O, E, R>;
}

export type Any = Procedure.Member<Logical>;

function declare<N extends string, S extends Schema.Top, O extends Schema.Top, E>(
  name: N,
  options: Options<S, O, Schema.Schema<E>>,
): Fn<N, S, O, Schema.Schema<E>> {
  type I = S["Type"];
  const { input, output, key, memo = true, error = Schema.Never } = options;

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
      _tag: options._tag ?? "Fn",
      ...(options.config && { config: options.config }),
      ...relations(name, input, output, error),
      key,
      memo,
      memoKey: <R extends string>(arg: Expression<I, R>) =>
        expression(arg[ExpressionTypeId].relation, MemoKey, {
          memoKey: name,
          argument: arg[ExpressionTypeId].node,
        }),
      call,
      rpc: Procedure.procedure(name, { input, output, error }),
      toLayer,
    },
  );

  function toLayer<R>(implementation: Run<I, O["Type"], E, R> | Handler<I, O["Type"], E, R>) {
    const handler = typeof implementation === "function" ? { run: implementation } : implementation;

    // TODO: Compare Modal parameterized classes and enter/exit hooks with Effect LayerMap,
    // scoped acquisition and idle teardown. Separate warm-worker placement from local reuse.
    // Inline definitions also contain schemas and run. Only physical options
    // travel with the procedure so planning never constructs a customer layer.
    const { execution = "durable", batch, timeout, retry, resources } = handler;

    if (retry && (!Number.isSafeInteger(retry.maxAttempts) || retry.maxAttempts < 1)) {
      throw new RangeError(`${name}: retry.maxAttempts must be a positive integer`);
    }

    if (
      retry?.multiplier !== undefined &&
      (!Number.isFinite(retry.multiplier) || retry.multiplier <= 0)
    ) {
      throw new RangeError(`${name}: retry.multiplier must be positive and finite`);
    }

    const rpc = definition.rpc.annotate(Requirements, {
      execution,
      batch,
      ...(resources && { resources }),
      ...(timeout !== undefined && { timeout }),
      ...(retry && { retry }),
    });

    return Procedure.toLayer(definition, rpc, handler);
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
): Fn<N, I, O, E> & { readonly Live: Implementation<N, I, O, E, R> & Scheduled<Id> };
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
  readonly Live: Implementation<N, I, O, E, Exclude<R, Evaluation>> & Scheduled<Id>;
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
