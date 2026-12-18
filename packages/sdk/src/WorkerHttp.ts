import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpEffect from "effect/http/HttpEffect";
import * as Layer from "effect/Layer";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";

import * as Worker from "./Worker.ts";

export const layer = (options: Parameters<typeof RpcClient.layerProtocolHttp>[0]) =>
  Worker.layerClient.pipe(
    Layer.provide(RpcClient.layerProtocolHttp(options)),
    Layer.provide(RpcSerialization.layerJson),
    Layer.provide(FetchHttpClient.layer),
  );

// Mount behind the host's authentication boundary. The forwarding slot owns
// the grant; this endpoint only executes the worker's physical procedures.
export function toHttpEffect<S extends Worker.Source>(source: S) {
  return serve(Worker.from(source));
}

function serve<R extends Rpc.Any, E, Services>(worker: Worker.Worker<R, E, Services>) {
  return Effect.gen(function* () {
    const services = yield* Layer.build(Layer.merge(worker.layer, RpcSerialization.layerJson));
    return yield* RpcServer.toHttpEffect(worker.rpcs).pipe(Effect.provideContext(services));
  });
}

export function toWebHandler<S extends Worker.Source>(source: S) {
  return toHttpEffect(source).pipe(Effect.map(HttpEffect.toWebHandler));
}
