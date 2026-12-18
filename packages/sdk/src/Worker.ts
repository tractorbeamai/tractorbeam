import type * as Effect from "effect/Effect";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

export type Target = {
  readonly rpc: Rpc.Any;
  readonly execute: (payload: never) => Effect.Effect<unknown, unknown, unknown>;
};

export function make<const T extends readonly Target[]>(...targets: T) {
  type Procedure = T[number]["rpc"];
  type Handlers = { [A in T[number] as A["rpc"]["_tag"]]: A["execute"] };
  const rpcs = RpcGroup.make(...targets.map((target): Procedure => target.rpc));

  if (rpcs.requests.size !== targets.length) {
    throw new Error("Worker procedure names must be unique");
  }

  // fromEntries erases the correlation between the literal RPC tag and its
  // handler. Both come from the same declaration, never parallel lists.
  const handlers = Object.fromEntries(targets.map(({ rpc, execute }) => [rpc._tag, execute]));
  const layer = rpcs.toLayer(handlers as RpcGroup.HandlersFrom<Procedure> & Handlers);
  return { rpcs, layer };
}

export function from<
  const F extends readonly Target[],
  const O extends readonly Target[],
>(pipeline: { functions: F; outboxes: O }) {
  return make(...pipeline.functions, ...pipeline.outboxes);
}
