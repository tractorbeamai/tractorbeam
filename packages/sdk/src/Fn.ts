import type * as Arr from "effect/Array";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type { Execution as Attempt } from "./Execution.ts";
import { type Endpoint, procedure } from "./internal/procedure.ts";
import { named } from "./internal/service.ts";
import { Expr, expression, type Expression } from "./Query.ts";
import type { Requirement } from "./Resource.ts";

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

type Execution = {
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
    // TODO: Specify per-item failures and retry regrouping.
    readonly run: Run<Arr.NonEmptyReadonlyArray<I>, readonly O[], E, R>;
  };
export type Handler<I, O, E, R = never> = Single<I, O, E, R> | Batched<I, O, E, R>;
type Live<N extends string, R> = Layer.Layer<
  `Function/${N}`,
  never,
  Exclude<R, Scope.Scope | Attempt>
>;

type Options<I extends Schema.Top, O extends Schema.Top, E> = {
  input: I;
  output: O;
  error?: Schema.Schema<E>;
  // Equal keys within this function must designate interchangeable inputs.
  // Omit for the whole input. An empty projection gives one key for all rows.
  key?: Key<NoInfer<I["Type"]>>;
  // Active demand always shares work. False retires the outcome at zero demand.
  memo?: boolean;
};

// The logical declaration and its physical procedure, without a handler.
export interface Definition<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  E,
> extends Endpoint<N, I, O["Type"], E, `Function/${N}`> {
  readonly id: N;
  readonly input: I;
  readonly output: O;
  readonly error: Schema.Schema<E>;
  // A demanded key has None while queued, running or waiting to retry. Only a terminal
  // typed outcome becomes Some. Retraction removes demand; a defect is not a typed failure.
  readonly outcome: Schema.Option<Schema.Result<O, Schema.Schema<E>>>;
  readonly fields: Key<I["Type"]> | undefined;
  readonly memo: boolean;
  readonly call: <R extends string>(arg: Expression<I["Type"], R>) => Expression<O["Type"], R, O>;
}

export interface Implementation<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  E,
  R,
> extends Definition<N, I, O, E> {
  readonly Live: Live<N, R>;
}

export interface Implement<N extends string, I extends Schema.Top, O extends Schema.Top, E> {
  <R, Id extends string = never>(
    implementation: Batched<I["Type"], O["Type"], E, R, Id>,
  ): Implementation<N, I, O, E, R> & Scheduled<Id>;
  <R, Id extends string = never>(
    implementation: Run<I["Type"], O["Type"], E, R> | Single<I["Type"], O["Type"], E, R, Id>,
  ): Implementation<N, I, O, E, R> & Scheduled<Id>;
  <R>(implementation: Handler<I["Type"], O["Type"], E, R>): Implementation<N, I, O, E, R>;
}

export interface Fn<N extends string, I extends Schema.Top, O extends Schema.Top, E>
  extends
    Context.Service<`Function/${N}`, Handler<I["Type"], O["Type"], E>>,
    Definition<N, I, O, E> {
  readonly implement: Implement<N, I, O, E>;
}

// Any declaration or implementation a pipeline can list.
export interface Any {
  readonly id: string;
  readonly fields: readonly string[] | undefined;
  readonly memo: boolean;
  readonly rpc: Rpc.Any;
}

function declareFn<N extends string, S extends Schema.Top, O extends Schema.Top, E>(
  name: N,
  options: Options<S, O, E>,
): Fn<N, S, O, E> {
  type I = S["Type"];
  const { input, output, key, memo = true, error = Schema.Never } = options;
  // TODO: Define sync/async projections over the outcome relation, including terminal
  // failure propagation and handle lifetime when the last consumer retracts.
  const outcome = Schema.Option(Schema.Result(output, error));
  const service = named<Handler<I, O["Type"], E>>()("Function", name);

  const call = <R extends string>(arg: Expression<I, R>) =>
    expression(arg[Expr].relation, output, { call: name, argument: arg[Expr].node });

  const target = procedure<N, S, O["Type"], E, `Function/${N}`>(
    name,
    { input, output, error },
    service,
  );

  const definition: Definition<N, S, O, E> = {
    id: name,
    input,
    output,
    error,
    outcome,
    fields: key,
    memo,
    call,
    ...target,
  };

  // TODO: Explore one identity per Fn, as Workflow and Entity keep theirs. Put
  // plan-visible options (execution, batch, retry, timeout, resources) on the
  // declaration as separate Context.Reference annotations with their own
  // defaults, and have `toLayer(run)` return only Layer<Function/N>. Planners
  // would still read requirements without acquiring worker services, and
  // pipelines could stop accepting non-key implementation objects.
  function implement<R>(implementation: Run<I, O["Type"], E, R> | Handler<I, O["Type"], E, R>) {
    const handler = typeof implementation === "function" ? { run: implementation } : implementation;

    // TODO: Compare Modal parameterized classes and enter/exit hooks with Effect LayerMap,
    // scoped acquisition and idle teardown. Separate warm-worker placement from local reuse.
    const Live = Layer.effect(
      service,
      Effect.map(Effect.context<R>(), (context): Handler<I, O["Type"], E> => {
        const invoke = <A>(effect: Effect.Effect<A, E, R>) =>
          Effect.provideContext(Effect.scoped(effect), context);

        if (handler.batch) {
          return {
            ...handler,
            run: (inputs: Arr.NonEmptyReadonlyArray<I>) => invoke(handler.run(inputs)),
          };
        }

        return { ...handler, run: (input: I) => invoke(handler.run(input)) };
      }),
    );

    // Inline definitions also contain schemas and run. Only physical options
    // travel with the procedure so planning never constructs a customer layer.
    const { execution = "durable", batch, timeout, retry, resources } = handler;

    const rpc = target.rpc.annotate(Requirements, {
      execution,
      batch,
      ...(resources && { resources }),
      ...(timeout !== undefined && { timeout }),
      ...(retry && { retry }),
    });

    return { ...definition, Live, rpc };
  }

  return Object.assign(service, definition, { implement: implement as Implement<N, S, O, E> });
}

function makeFn<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  R,
  E = never,
  Id extends string = never,
>(
  name: N,
  options: Options<I, O, E> & Batched<I["Type"], O["Type"], NoInfer<E>, R, Id>,
): Fn<N, I, O, E> & Scheduled<Id> & { readonly Live: Live<N, R> };
function makeFn<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  R,
  E = never,
  Id extends string = never,
>(
  name: N,
  options: Options<I, O, E> & Single<I["Type"], O["Type"], NoInfer<E>, R, Id>,
): Fn<N, I, O, E> & Scheduled<Id> & { readonly Live: Live<N, R> };
function makeFn<N extends string, I extends Schema.Top, O extends Schema.Top, E = never>(
  name: N,
  options: Options<I, O, E> & {
    run?: never;
    batch?: never;
  },
): Fn<N, I, O, E>;

function makeFn<N extends string, I extends Schema.Top, O extends Schema.Top, R, E>(
  name: N,
  options: Options<I, O, E> & (Handler<I["Type"], O["Type"], E, R> | { run?: never }),
) {
  const fn = declareFn(name, options);

  if (!options.run) {
    return fn;
  }

  return Object.assign(fn, fn.implement(options));
}

export { makeFn as make };
