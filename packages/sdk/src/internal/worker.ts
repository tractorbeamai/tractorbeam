import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";
import type * as Scope from "effect/Scope";

import type { Execution } from "../Execution.ts";
import type { Requirement } from "./resource.ts";
import * as WorkerProtocol from "./workerProtocol.ts";

export const Rpcs = Symbol.for("@tractorbeam/sdk/Worker/Rpcs");
export const Handlers = Symbol.for("@tractorbeam/sdk/Worker/Handlers");

export const RpcId = Symbol.for("@tractorbeam/sdk/Worker/Rpc");
export const Resources = Symbol.for("@tractorbeam/sdk/Worker/Resources");

export type AnyImplementation<D, P extends Rpc.Any = Rpc.Any> = Layer.Layer<
  never,
  never,
  object | string | symbol
> & {
  readonly definition: D;
  readonly [RpcId]: P;
  readonly [Resources]: readonly Requirement<never>[];
};

export type Member<D> = (D & { readonly [RpcId]: Rpc.Any }) | AnyImplementation<D>;

export type HandlerLayer<D, P extends Rpc.Any, R, Id extends string = never> = Layer.Layer<
  Rpc.Handler<P["_tag"]>,
  never,
  Exclude<Exclude<R, Execution>, Scope.Scope>
> & {
  readonly definition: D;
  readonly [RpcId]: P;
  readonly [Resources]: readonly Requirement<never, Id>[];
};

export function handlerLayer<D, P extends Rpc.Any, R, Id extends string = never>(
  definition: D,
  rpc: P,
  resources: readonly Requirement<never, Id>[],
  execute: (
    assignment: Rpc.Payload<P>,
  ) => Effect.Effect<Rpc.Success<P>, WorkerProtocol.Rejected, R>,
) {
  // Specialize RpcGroup's union lookup to this single, non-streaming procedure.
  const group = RpcGroup.make(rpc) as RpcGroup.RpcGroup<typeof rpc> & {
    toLayerHandler: (
      tag: P["_tag"],
      run: typeof execute,
    ) => Layer.Layer<Rpc.Handler<P["_tag"]>, never, R>;
  };

  return Object.assign(group.toLayerHandler(rpc._tag, execute), {
    definition,
    [RpcId]: rpc,
    [Resources]: resources,
  });
}

export type Worker<R extends Rpc.Any, E, Services, Id = string> = {
  readonly [Rpcs]: RpcGroup.RpcGroup<R>;
  readonly [Handlers]: Layer.Layer<Rpc.ToHandler<R>, E, Services>;
  readonly [Resources]: ReadonlyMap<string, readonly Requirement<never, Id>[]>;
};

export type Implementation<R extends Rpc.Any = Rpc.Any> =
  | AnyImplementation<unknown, R>
  | { readonly Live: AnyImplementation<unknown, R> };
type Live<T> = T extends { readonly Live: infer L } ? L : T;

export type Implemented<R extends Rpc.Any = WorkerProtocol.Procedure> = {
  readonly functions: readonly Implementation<R>[];
  readonly outboxes: readonly Implementation<R>[];
};

export type AnyWorker<E, Services, R extends Rpc.Any = WorkerProtocol.Procedure, Id = string> = {
  readonly [Rpcs]: RpcGroup.Any & { readonly requests: ReadonlyMap<string, R> };
  readonly [Handlers]: Layer.Layer<never, E, Services>;
  readonly [Resources]: Worker<R, E, Services, Id>[typeof Resources];
};

export type Source<R extends Rpc.Any = Rpc.Any> = Implemented<R> | AnyWorker<unknown, unknown, R>;

export type From<S extends Source> =
  S extends Implemented<Rpc.Any>
    ? {
        rpc: Live<S["functions" | "outboxes"][number]>[typeof RpcId];
        handlers: Live<S["functions" | "outboxes"][number]>;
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
  Layer.Services<Live<T[number]>>,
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
    [Resources]: new Map(layers.map((layer) => [layer[RpcId]._tag, layer[Resources]])),
  };
}

// The engine's control client. Provide an RpcClient.Protocol to Client.layer.
export class Client extends Context.Service<Client>()("@tractorbeam/sdk/internal/worker/Client", {
  make: RpcClient.make(WorkerProtocol.Control),
}) {
  static readonly layer = Layer.effect(this)(this.make);
}

export const slot = Effect.fnUntraced(function* <R extends WorkerProtocol.Procedure>(
  engine: WorkerProtocol.Client,
  group: RpcGroup.RpcGroup<R>,
) {
  const invoke = yield* RpcTest.makeClient(group, { flatten: true });

  const run = WorkerProtocol.take(engine, group, invoke).pipe(
    Effect.catchTag("StaleAssignment", () => Effect.void),
    Effect.forever,
  );

  return { run };
});

// One outbound slot. Keep both clients and the handler layer alive across takes.
const runWorker = Effect.fnUntraced(function* <R extends WorkerProtocol.Procedure, E, Services>(
  worker: Worker<R, E, Services>,
) {
  const engine = yield* Client;
  const handlers = yield* Layer.build(worker[Handlers]);
  const { run } = yield* slot(engine, worker[Rpcs]).pipe(Effect.provideContext(handlers));
  return yield* run;
}, Effect.scoped);

export function run<S extends Source<WorkerProtocol.Procedure>>(source: S) {
  return runWorker(from(source));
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
