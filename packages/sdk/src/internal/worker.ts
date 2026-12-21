import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";

import { RpcId, Setup, type AnyImplementation } from "./procedure.ts";
import type { Binding } from "./resource.ts";
import * as WorkerProtocol from "./workerProtocol.ts";

export const Rpcs = Symbol.for("@tractorbeam/sdk/Worker/Rpcs");
export const Handlers = Symbol.for("@tractorbeam/sdk/Worker/Handlers");

type Policies<Id> = Effect.Effect<ReadonlyMap<string, readonly Binding[]>, never, Id>;

type Built = { [Rpcs]: RpcGroup.Any; [Handlers]: Layer.Any; [Setup]: Policies<unknown> };

export type Worker<R extends Rpc.Any, E, Services, Id = unknown> = {
  readonly [Rpcs]: RpcGroup.RpcGroup<R>;
  readonly [Handlers]: Layer.Layer<Rpc.ToHandler<R>, E, Services>;
  readonly [Setup]: Policies<Id>;
};

export type Implementation<R extends Rpc.Any = Rpc.Any> =
  | AnyImplementation<unknown, R>
  | { readonly Live: AnyImplementation<unknown, R> };
type Live<T> = T extends { readonly Live: infer L } ? L : T;

export type Implemented<R extends Rpc.Any = WorkerProtocol.Procedure> = {
  readonly functions: readonly Implementation<R>[];
  readonly outboxes: readonly Implementation<R>[];
};

export type AnyWorker<E, Services, R extends Rpc.Any = WorkerProtocol.Procedure> = {
  readonly [Rpcs]: RpcGroup.Any & { readonly requests: ReadonlyMap<string, R> };
  readonly [Handlers]: Layer.Layer<never, E, Services>;
  readonly [Setup]: Policies<unknown>;
};

export type Source<R extends Rpc.Any = Rpc.Any> = Implemented<R> | AnyWorker<unknown, unknown, R>;

type Procedures<S extends Source> =
  S extends Implemented<Rpc.Any>
    ? Live<S["functions" | "outboxes"][number]>[typeof RpcId]
    : S extends { [Rpcs]: { readonly requests: ReadonlyMap<string, infer R extends Rpc.Any> } }
      ? R
      : never;
export type Dependencies<S extends Source> =
  S extends Implemented<Rpc.Any>
    ? Live<S["functions" | "outboxes"][number]>
    : S extends { [Handlers]: infer L extends Layer.Any }
      ? L
      : never;

type ResourceServices<S extends Source> =
  S extends Implemented<Rpc.Any>
    ? Effect.Services<Live<S["functions" | "outboxes"][number]>[typeof Setup]>
    : S extends { readonly [Setup]: Policies<infer Id> }
      ? Id
      : never;

export function make<const T extends readonly Implementation[]>(
  ...implementations: T
): Worker<
  Live<T[number]>[typeof RpcId],
  never,
  Layer.Services<Live<T[number]>>,
  Effect.Services<Live<T[number]>[typeof Setup]>
>;

export function make(...implementations: readonly Implementation[]): Built {
  const layers = implementations.map((i) => ("Live" in i ? i.Live : i));
  const rpcs = RpcGroup.make(...layers.map((layer) => layer[RpcId]));

  if (rpcs.requests.size !== implementations.length) {
    throw new Error("Functions and outboxes must have unique names");
  }

  const bindings = layers.map(({ [RpcId]: rpc, [Setup]: setup }) =>
    Effect.map(setup, (resources) => [rpc._tag, resources] as const),
  );

  return {
    [Rpcs]: rpcs,
    [Handlers]: Layer.mergeAll(Layer.empty, ...layers),
    [Setup]: Effect.map(Effect.all(bindings, { concurrency: 1 }), (entries) => new Map(entries)),
  };
}

// The engine's control client. Provide an RpcClient.Protocol to Client.layer.
export class Client extends Context.Service<Client>()("@tractorbeam/sdk/internal/worker/Client", {
  make: RpcClient.make(WorkerProtocol.Control),
}) {
  static readonly layer = Layer.effect(this)(this.make);
}

// One outbound slot. Keep both clients and the handler layer alive across takes.
const runWorker = Effect.fnUntraced(function* <R extends WorkerProtocol.Procedure, E, Services>(
  worker: Worker<R, E, Services>,
) {
  const engine = yield* Client;
  const handlers = yield* Layer.build(worker[Handlers]);

  const invoke = yield* RpcTest.makeClient(worker[Rpcs], { flatten: true }).pipe(
    Effect.provideContext(handlers),
  );

  return yield* WorkerProtocol.take(engine, worker[Rpcs], invoke).pipe(
    Effect.catchTag("StaleAssignment", () => Effect.void),
    Effect.forever,
  );
}, Effect.scoped);

export function run<S extends Source<WorkerProtocol.Procedure>>(source: S) {
  return runWorker(from(source));
}

export function from<S extends Source>(
  source: S,
): Worker<
  Procedures<S>,
  Layer.Error<Dependencies<S>>,
  Layer.Services<Dependencies<S>>,
  ResourceServices<S>
>;

export function from(source: Source): Built {
  return Rpcs in source ? source : make(...source.functions, ...source.outboxes);
}
