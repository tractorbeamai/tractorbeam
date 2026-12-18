import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Struct from "effect/Struct";

import * as WorkerProtocol from "./internal/workerProtocol.ts";

export type Worker<R extends Rpc.Any, E, Services> = {
  readonly rpcs: RpcGroup.RpcGroup<R>;
  readonly layer: Layer.Layer<Rpc.ToHandler<R>, E, Services>;
};

export type Target = {
  readonly Live: Layer.Layer<never, never, object | string | symbol>;
  readonly rpc: Rpc.Any;
  readonly execute: (payload: never) => Effect.Effect<unknown, unknown, unknown>;
};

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

// One outbound slot. Keep both clients and the handler layer alive across takes.
export function run<R extends WorkerProtocol.Procedure, E, Services>(
  worker: Worker<R, E, Services>,
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const engine = yield* RpcClient.make(WorkerProtocol.Control);
      const handlers = yield* Layer.build(worker.layer);

      const invoke = yield* RpcTest.makeClient(worker.rpcs, { flatten: true }).pipe(
        Effect.provideContext(handlers),
      );

      return yield* WorkerProtocol.take(engine, worker.rpcs, invoke).pipe(
        Effect.catchTag("StaleAssignment", () => Effect.void),
        Effect.forever,
      );
    }),
  );
}

export function from<
  const F extends readonly Target[],
  const O extends readonly Target[],
>(pipeline: { functions: F; outboxes: O }) {
  return make(...pipeline.functions, ...pipeline.outboxes);
}
