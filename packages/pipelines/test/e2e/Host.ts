import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Effect from "effect/Effect";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";

import { layerAssignments } from "../../src/internal/local/localPipelineEngine.ts";
import { Control } from "../../src/internal/workerProtocol.ts";
import { Storage } from "../sqlite.ts";
import { AgentAnalytics, run, worker } from "./Analytics.ts";

export function host<E, R>(startSlot: (url: string) => Effect.Effect<never, E, R>) {
  return Effect.scoped(
    Effect.gen(function* () {
      const services = yield* Layer.build(
        Layer.mergeAll(
          AgentAnalytics.layer.pipe(
            Layer.provideMerge(layerAssignments(worker)),
            Layer.provide(Storage),
          ),
          RpcSerialization.layerJson,
          NodeHttpServer.layerTest,
        ),
      );

      return yield* Effect.gen(function* () {
        const http = yield* RpcServer.toHttpEffect(Control);
        const server = yield* HttpServer.HttpServer;
        yield* server.serve(http);
        const url = `${HttpServer.formatAddress(server.address)}/rpc`;
        return yield* Effect.raceFirst(run, startSlot(url));
      }).pipe(Effect.provideContext(services));
    }),
  );
}
