import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpEffect from "effect/http/HttpEffect";
import * as Layer from "effect/Layer";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";

import { Client } from "./internal/worker/outbound.ts";
import * as Worker from "./internal/worker/worker.ts";

// Effect decodes a reply without checking its status, so a gateway's error page
// would look like malformed RPC data.
const StatusChecked = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(HttpClient.HttpClient, HttpClient.filterStatusOk),
);

// Push physical calls to a worker using the host's HTTP client.
export const layerProtocol = (options: Parameters<typeof RpcClient.layerProtocolHttp>[0]) =>
  RpcClient.layerProtocolHttp(options).pipe(
    Layer.provide(RpcSerialization.layerJson),
    Layer.provide(StatusChecked),
  );

// Poll an engine for assignments from an outbound-only worker.
export const layer = (options: Parameters<typeof RpcClient.layerProtocolHttp>[0]) =>
  Client.layer.pipe(Layer.provide(layerProtocol(options)), Layer.provide(FetchHttpClient.layer));

const serve = Effect.fnUntraced(function* <R extends Rpc.Any, E, Services>(
  worker: Worker.Worker<R, E, Services>,
) {
  const services = yield* Layer.build(
    Layer.merge(Worker.remoteHandlers(worker), RpcSerialization.layerJson),
  );

  // A handler defect must fail only its own request on the engine's shared client.
  return yield* RpcServer.toHttpEffect(worker[Worker.Rpcs], { disableFatalDefects: true }).pipe(
    Effect.provideContext(services),
  );
});

// Mount behind the host's authentication boundary. Only the engine or a
// forwarding slot should be able to invoke the worker's procedures.
export function toHttpEffect<S extends Worker.Source>(source: S) {
  return serve(Worker.from(source));
}

export function toWebHandler<S extends Worker.Source>(source: S) {
  return toHttpEffect(source).pipe(Effect.map(HttpEffect.toWebHandler));
}
