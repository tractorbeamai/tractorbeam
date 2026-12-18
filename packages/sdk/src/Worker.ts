import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Struct from "effect/Struct";

import * as WorkerProtocol from "./WorkerProtocol.ts";

export type Worker<R extends Rpc.Any, E, Services> = {
  readonly rpcs: RpcGroup.RpcGroup<R>;
  readonly layer: Layer.Layer<Rpc.ToHandler<R>, E, Services>;
};

export type Target<R extends Rpc.Any = Rpc.Any> = {
  readonly Live: Layer.Layer<never, never, object | string | symbol>;
  readonly rpc: R;
  readonly execute: (payload: never) => Effect.Effect<unknown, unknown, unknown>;
};

export type Implemented<R extends Rpc.Any = Rpc.Any> = {
  readonly functions: readonly Target<R>[];
  readonly outboxes: readonly Target<R>[];
};

export type Source<R extends Rpc.Any = Rpc.Any> =
  | Implemented<R>
  | {
      readonly rpcs: RpcGroup.Any & { readonly requests: ReadonlyMap<string, R> };
      readonly layer: Layer.Layer<never, unknown, unknown>;
    };

type Procedures<S extends Source> =
  S extends Implemented<Rpc.Any>
    ? S["functions" | "outboxes"][number]["rpc"]
    : S extends { rpcs: RpcGroup.RpcGroup<infer R> }
      ? R
      : never;
type Dependencies<S extends Source> =
  S extends Implemented<Rpc.Any>
    ? S["functions" | "outboxes"][number]["Live"]
    : S extends { layer: infer L extends Layer.Any }
      ? L
      : never;

export function make<const T extends readonly Target[]>(...targets: T) {
  type Procedure = T[number]["rpc"];
  type Handlers = { [A in T[number] as A["rpc"]["_tag"]]: A["execute"] };
  const rpcs = RpcGroup.make(...targets.map<Procedure>(Struct.get("rpc")));

  if (rpcs.requests.size !== targets.length) {
    throw new Error("Worker procedure names must be unique");
  }

  // fromEntries erases the correlation between the literal RPC tag and its
  // handler. Both come from the same declaration, never parallel lists.
  const handlers = Object.fromEntries(targets.map(({ rpc, execute }) => [rpc._tag, execute]));

  const Implementations = Layer.mergeAll(
    Layer.empty,
    ...targets.map<T[number]["Live"]>(Struct.get("Live")),
  );

  const layer = rpcs
    .toLayer(handlers as RpcGroup.HandlersFrom<Procedure> & Handlers)
    .pipe(Layer.provide(Implementations));

  return { rpcs, layer };
}

// The engine's control client. Provide an RpcClient.Protocol to Client.layer.
export class Client extends Context.Service<Client>()("@tractorbeam/sdk/Worker/Client", {
  make: RpcClient.make(WorkerProtocol.Control),
}) {
  static readonly layer = Layer.effect(this)(this.make);
}

// One outbound slot. Keep both clients and the handler layer alive across takes.
const runWorker = Effect.fnUntraced(function* <R extends WorkerProtocol.Procedure, E, Services>(
  worker: Worker<R, E, Services>,
) {
  const engine = yield* Client;
  const handlers = yield* Layer.build(worker.layer);

  const invoke = yield* RpcTest.makeClient(worker.rpcs, { flatten: true }).pipe(
    Effect.provideContext(handlers),
  );

  return yield* WorkerProtocol.take(engine, worker.rpcs, invoke).pipe(
    Effect.catchTag("StaleAssignment", () => Effect.void),
    Effect.forever,
  );
}, Effect.scoped);

export function run<S extends Source<WorkerProtocol.Procedure>>(source: S) {
  return runWorker(from(source));
}

export function from<S extends Source>(
  source: S,
): Worker<Procedures<S>, Layer.Error<Dependencies<S>>, Layer.Services<Dependencies<S>>>;

export function from(source: Source) {
  return "rpcs" in source ? source : make(...source.functions, ...source.outboxes);
}
