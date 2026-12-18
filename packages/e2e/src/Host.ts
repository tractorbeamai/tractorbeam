import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Assignments from "@tractorbeam/engine/Assignments";
import { Worker } from "@tractorbeam/sdk";
import * as Effect from "effect/Effect";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";

import { Analytics, run } from "./Analytics.ts";

export function host<E, R>(startSlot: (url: string) => Effect.Effect<never, E, R>) {
  return Effect.scoped(
    Effect.gen(function* () {
      const queue = yield* Assignments.makeMemory(Worker.from(Analytics).rpcs);

      const services = yield* Layer.build(
        Layer.mergeAll(
          queue.layer,
          Analytics.layer.pipe(Layer.provide(queue.engine)),
          RpcSerialization.layerJson,
          NodeHttpServer.layerTest,
        ),
      );

      return yield* Effect.gen(function* () {
        const http = yield* RpcServer.toHttpEffect(Assignments.Control);
        const server = yield* HttpServer.HttpServer;
        yield* server.serve(http);
        const url = `${HttpServer.formatAddress(server.address)}/rpc`;
        return yield* Effect.raceFirst(run, startSlot(url));
      }).pipe(Effect.provideContext(services));
    }),
  );
}
