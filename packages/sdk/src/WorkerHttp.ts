import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpEffect from "effect/http/HttpEffect";
import * as Layer from "effect/Layer";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";

import * as Worker from "./internal/worker.ts";

export const layer = (options: Parameters<typeof RpcClient.layerProtocolHttp>[0]) =>
  Worker.Client.layer.pipe(
    Layer.provide(RpcClient.layerProtocolHttp(options)),
    Layer.provide(RpcSerialization.layerJson),
    Layer.provide(FetchHttpClient.layer),
  );

const serve = Effect.fnUntraced(function* <R extends Rpc.Any, E, Services>(
  worker: Worker.Worker<R, E, Services>,
) {
  const services = yield* Layer.build(
    Layer.merge(worker[Worker.Handlers], RpcSerialization.layerJson),
  );

  return yield* RpcServer.toHttpEffect(worker[Worker.Rpcs]).pipe(Effect.provideContext(services));
});

// Mount behind the host's authentication boundary. The forwarding slot owns
// the grant; this endpoint only executes the worker's physical procedures.
export function toHttpEffect<S extends Worker.Source>(source: S) {
  return serve(Worker.from(source));
}

export function toWebHandler<S extends Worker.Source>(source: S) {
  return toHttpEffect(source).pipe(Effect.map(HttpEffect.toWebHandler));
}
