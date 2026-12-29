import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import type * as Scope from "effect/Scope";

import type { Logical, Procedure } from "../execution/logicalCall.ts";
import type { Execution, Measurement } from "../execution/physicalCall.ts";
import { type Requirement, UsageRecorder } from "../scheduling/resource.ts";
import type { AnyRpc, Rejected, Response } from "./protocol.ts";

export const Rpcs = Symbol.for("@tractorbeam/pipelines/Worker/Rpcs");
export const Handlers = Symbol.for("@tractorbeam/pipelines/Worker/Handlers");

export const RpcId = Symbol.for("@tractorbeam/pipelines/Worker/Rpc");
export const Resources = Symbol.for("@tractorbeam/pipelines/Worker/Resources");
export const Bindings = Symbol.for("@tractorbeam/pipelines/Worker/Bindings");

type Declaration = { readonly [Logical]: Procedure };

/** How a worker implements a declaration, and what else the pipeline must list for it. */
export type Binding<D = Declaration, Id = string> = {
  readonly definition: D;
  /** Whether an attempt can suspend for other functions and resume with their results. */
  readonly replays: boolean;
  readonly [Resources]: readonly Requirement<never, Id>[];
};

type AnyImplementation<D, P extends Rpc.Any = Rpc.Any> = Layer.Layer<
  never,
  never,
  object | string | symbol
> &
  Binding<D> & { readonly [RpcId]: P };

export type Member<D> =
  | (D & { readonly [RpcId]: Rpc.Any; readonly Live?: AnyImplementation<D> })
  | AnyImplementation<D>;

export type HandlerLayer<D, P extends Rpc.Any, R, Id extends string = never> = Layer.Layer<
  Rpc.Handler<P["_tag"]>,
  never,
  Exclude<Exclude<R, Execution>, Scope.Scope>
> &
  Binding<D, Id> & { readonly [RpcId]: P };

export function handlerLayer<D, P extends Rpc.Any, R, Id extends string = never>(
  definition: D,
  rpc: P,
  {
    replays,
    resources,
  }: Pick<Binding, "replays"> & {
    readonly resources: readonly Requirement<never, Id>[];
  },
  execute: (
    assignment: Rpc.Payload<P>,
  ) => Effect.Effect<Extract<Rpc.Success<P>, { replies: unknown }>["replies"], Rejected, R>,
) {
  const run = (assignment: Rpc.Payload<P>) => {
    const usage: Measurement[] = [];

    const record = (measurement: Measurement) =>
      resources.some(({ resource }) => resource.name === measurement.resource)
        ? Effect.sync(() => void usage.push(measurement))
        : Effect.die(
            new Error(`${rpc._tag} must list ${measurement.resource} in resources to record usage`),
          );

    return execute(assignment).pipe(
      Effect.scoped,
      Effect.provideService(UsageRecorder, record),
      Effect.map((replies) => ({ replies, usage })),
      // The report leaves out what went wrong, so log it where the handler ran.
      Effect.catchDefect((defect) =>
        Effect.as(Effect.logError(`${rpc._tag} failed unexpectedly`, Cause.die(defect)), {
          defect,
          usage,
        }),
      ),
    ) as Effect.Effect<
      Rpc.Success<P> & Response<unknown, unknown>,
      Rejected,
      Exclude<R, Scope.Scope>
    >;
  };

  // Specialize RpcGroup's union lookup to this single, non-streaming procedure.
  const group = RpcGroup.make(rpc) as RpcGroup.RpcGroup<typeof rpc> & {
    toLayerHandler: (
      tag: P["_tag"],
      handler: typeof run,
    ) => Layer.Layer<Rpc.Handler<P["_tag"]>, never, Exclude<R, Scope.Scope>>;
  };

  return Object.assign(group.toLayerHandler(rpc._tag, run), {
    definition,
    replays,
    [RpcId]: rpc,
    [Resources]: resources,
  });
}

export type Worker<R extends Rpc.Any, E, Services, Id = string> = {
  readonly [Rpcs]: RpcGroup.RpcGroup<R>;
  readonly [Handlers]: Layer.Layer<Rpc.ToHandler<R>, E, Services>;
  readonly [Bindings]: ReadonlyMap<string, Binding<Declaration, Id>>;
};

type Implementation<R extends Rpc.Any = Rpc.Any> =
  | AnyImplementation<Declaration, R>
  | { readonly Live: AnyImplementation<Declaration, R> };
type Live<T> = T extends { readonly Live: infer L } ? L : T;

export type Implemented<R extends Rpc.Any = AnyRpc> = {
  readonly functions: readonly Implementation<R>[];
  readonly outboxes: readonly Implementation<R>[];
};

export type AnyWorker<E, Services, R extends Rpc.Any = AnyRpc, Id = string> = {
  readonly [Rpcs]: RpcGroup.Any & { readonly requests: ReadonlyMap<string, R> };
  readonly [Handlers]: Layer.Layer<never, E, Services>;
  readonly [Bindings]: Worker<R, E, Services, Id>[typeof Bindings];
};

export type Source<R extends Rpc.Any = Rpc.Any> = Implemented<R> | AnyWorker<unknown, unknown, R>;

// A handler can call the functions hosted beside it.
type Linked<Services, Tag extends string> = Exclude<Services, `Fn/${Tag}`>;

/** Functions that these handlers call and nothing beside them hosts. */
export type Unlinked<L extends Layer.Any> = Extract<Layer.Services<L>, `Fn/${string}`>;

/**
 * The handlers to run in a separate process. The engine finds the functions they call, so
 * this process can leave them out.
 */
export const remoteHandlers = <R extends Rpc.Any, E, Services>(worker: Worker<R, E, Services>) =>
  // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- No handler reads a function it calls from its context.
  worker[Handlers] as Layer.Layer<Rpc.ToHandler<R>, E, Exclude<Services, `Fn/${string}`>>;

export type From<S extends Source> =
  S extends Implemented<Rpc.Any>
    ? {
        rpc: Live<S["functions" | "outboxes"][number]>[typeof RpcId];
        handlers: Layer.Layer<
          Rpc.ToHandler<Live<S["functions" | "outboxes"][number]>[typeof RpcId]>,
          never,
          Linked<
            Layer.Services<Live<S["functions" | "outboxes"][number]>>,
            Live<S["functions"][number]>[typeof RpcId]["_tag"]
          >
        >;
        resources: Effect.Services<
          Live<S["functions" | "outboxes"][number]>[typeof Resources][number]["prepare"]
        >;
      }
    : S extends AnyWorker<infer E, infer Services, infer R, infer Id>
      ? { rpc: R; handlers: Layer.Layer<never, E, Services>; resources: Id }
      : never;

/** Services needed to run handlers and enforce their resource policies in one engine. */
export type LocalRequirements<S extends Source> =
  | Layer.Services<From<S>["handlers"]>
  | From<S>["resources"];

export function make<const T extends readonly Implementation[]>(
  ...implementations: T
): Worker<
  Live<T[number]>[typeof RpcId],
  never,
  Linked<Layer.Services<Live<T[number]>>, Live<T[number]>[typeof RpcId]["_tag"]>,
  Effect.Services<Live<T[number]>[typeof Resources][number]["prepare"]>
>;

export function make(
  ...implementations: readonly Implementation[]
): AnyWorker<unknown, unknown, Rpc.Any, unknown> {
  const layers = implementations.map((i) => ("Live" in i ? i.Live : i));
  const rpcs = RpcGroup.make(...layers.map((layer) => layer[RpcId]));

  if (rpcs.requests.size !== implementations.length) {
    throw new Error("Functions and outboxes must have unique names");
  }

  return {
    [Rpcs]: rpcs,
    [Handlers]: Layer.mergeAll(Layer.empty, ...layers),
    [Bindings]: new Map(layers.map((layer) => [layer[RpcId]._tag, layer])),
  };
}

export function from<S extends Source>(
  source: S,
): Worker<
  From<S>["rpc"],
  Layer.Error<From<S>["handlers"]>,
  Layer.Services<From<S>["handlers"]>,
  From<S>["resources"]
>;

export function from(source: Source): AnyWorker<unknown, unknown, Rpc.Any, unknown> {
  return Rpcs in source ? source : make(...source.functions, ...source.outboxes);
}
