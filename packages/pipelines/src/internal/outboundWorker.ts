import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcTest from "effect/rpc/RpcTest";

import type { Procedure } from "./physicalRpc.ts";
import * as Worker from "./worker.ts";
import * as WorkerProtocol from "./workerProtocol.ts";

export class Client extends Context.Service<Client>()(
  // Keep the service key used by existing Worker.Client providers.
  // @effect-diagnostics-next-line deterministicKeys:off
  "@tractorbeam/pipelines/internal/worker/Client",
  { make: RpcClient.make(WorkerProtocol.Control) },
) {
  static readonly layer = Layer.effect(this)(this.make);
}

// One outbound slot. Keep both clients and the handler layer alive across takes.
const runWorker = Effect.fnUntraced(function* <R extends Procedure, E, Services>(
  worker: Worker.Worker<R, E, Services>,
) {
  const engine = yield* Client;
  const handlers = yield* Layer.build(worker[Worker.Handlers]);
  const group = worker[Worker.Rpcs];

  const invoke = yield* RpcTest.makeClient(group, { flatten: true }).pipe(
    Effect.provideContext(handlers),
  );

  return yield* WorkerProtocol.take(engine, group, invoke).pipe(
    Effect.catchTag("StaleAssignment", () => Effect.void),
    Effect.forever,
  );
}, Effect.scoped);

export function run<S extends Worker.Source<Procedure>>(source: S) {
  return runWorker(Worker.from(source));
}
