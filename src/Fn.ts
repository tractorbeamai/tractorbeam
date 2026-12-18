import type * as Arr from "effect/Array";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type { Execution as Attempt } from "./Execution.ts";
import { procedure } from "./internal/procedure.ts";
import { named } from "./internal/service.ts";
import { Expr, expression, type Expression } from "./Query.ts";

type Key<I> = (input: I) => Schema.Json;

type Execution<E> = {
  // TODO: Derive a version from the bound implementation and model, excluding scheduling changes.
  readonly version?: string;
  readonly timeout?: Duration.Input;
  // TODO: Explore serializing Effect Schedule for durable retries. Keep policies data-only for now.
  readonly retry?: {
    readonly maxAttempts: number;
    readonly initialDelay?: Duration.Input;
    readonly maxDelay?: Duration.Input;
    readonly multiplier?: number;
    readonly when?: readonly (E extends { readonly _tag: infer T extends string } ? T : never)[];
  };
};

type Run<I, O, E, R> = (input: I) => Effect.Effect<O, E, R>;
type Single<I, O, E, R> = Execution<E> & { readonly batch?: never; readonly run: Run<I, O, E, R> };
type Batched<I, O, E, R> = Execution<E> & {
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

type Definition<I extends Schema.Top, O extends Schema.Top, E> = {
  input: I;
  output: O;
  error?: Schema.Schema<E>;
  // Equal active inputs always share one outcome. False ends reuse at retirement.
  // Include a sample or event ID in the input for independent observations.
  // TODO: Lower key projections to DB expressions before dispatch.
  memo?: boolean | Key<I["Type"]>;
};

function declareFn<N extends string, S extends Schema.Top, O extends Schema.Top, E>(
  name: N,
  options: Definition<S, O, E>,
) {
  type I = S["Type"];
  const { input, output, memo = true, error = Schema.Never } = options;
  // A demanded key has None while queued, running or waiting to retry. Only a terminal
  // typed outcome becomes Some. Retraction removes demand; a defect is not a typed failure.
  // TODO: Define sync/async projections over the outcome relation, including terminal
  // failure propagation and handle lifetime when the last consumer retracts.
  const outcome = Schema.Option(Schema.Result(output, error));
  const service = named<Handler<I, O["Type"], E>>()("Function", name);

  const call = <R extends string>(arg: Expression<I, R>) =>
    expression(arg[Expr].relation, output, { call: name, argument: arg[Expr].node });

  function layer<R>(implementation: Batched<I, O["Type"], E, R>): Live<N, R>;
  function layer<R>(
    implementation: Run<I, O["Type"], E, R> | Single<I, O["Type"], E, R>,
  ): Live<N, R>;
  function layer<R>(implementation: Handler<I, O["Type"], E, R>): Live<N, R>;

  function layer<R>(implementation: Run<I, O["Type"], E, R> | Handler<I, O["Type"], E, R>) {
    const handler = typeof implementation === "function" ? { run: implementation } : implementation;
    // TODO: Compare Modal parameterized classes and enter/exit hooks with Effect LayerMap,
    // scoped acquisition and idle teardown. Separate warm-worker placement from local reuse.
    return Layer.effect(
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
  }

  return Object.assign(service, {
    id: name,
    input,
    output,
    error,
    outcome,
    memo,
    call,
    layer,
    ...procedure<N, S, O["Type"], E, `Function/${N}`>(name, { input, output, error }, service),
  });
}

type Declared<N extends string, I extends Schema.Top, O extends Schema.Top, E> = ReturnType<
  typeof declareFn<N, I, O, E>
>;

function makeFn<N extends string, I extends Schema.Top, O extends Schema.Top, R, E = never>(
  name: N,
  options: Definition<I, O, E> & Batched<I["Type"], O["Type"], NoInfer<E>, R>,
): Declared<N, I, O, E> & { readonly Live: Live<N, R> };
function makeFn<N extends string, I extends Schema.Top, O extends Schema.Top, R, E = never>(
  name: N,
  options: Definition<I, O, E> & Single<I["Type"], O["Type"], NoInfer<E>, R>,
): Declared<N, I, O, E> & { readonly Live: Live<N, R> };
function makeFn<N extends string, I extends Schema.Top, O extends Schema.Top, E = never>(
  name: N,
  options: Definition<I, O, E> & {
    run?: never;
    batch?: never;
  },
): Declared<N, I, O, E>;

function makeFn<N extends string, I extends Schema.Top, O extends Schema.Top, R, E>(
  name: N,
  options: Definition<I, O, E> & (Handler<I["Type"], O["Type"], E, R> | { run?: never }),
) {
  const fn = declareFn(name, options);

  if (!options.run) {
    return fn;
  }

  return Object.assign(fn, { Live: fn.layer(options) });
}

export { makeFn as make };
