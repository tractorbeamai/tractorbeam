# Worker

A **worker** runs your functions and writes to your destinations. Put it where it can reach the model and data it needs. Start in the engine's process. If your network allows only outbound connections, run a slot that polls for work. If your platform starts code on an incoming request, expose an HTTP handler behind your own authentication boundary.

Each implementation becomes an Effect RPC procedure with its own schemas. The examples use `Worker` and `WorkerHttp` from `@tractorbeam/sdk` and the pipeline from [Getting started](../getting-started.md).

## Make a worker

`Worker.make` takes `toLayer` results or declarations with an inline implementation. Procedure names must be unique. Assemble the worker before providing dependencies: `Layer.provide` and `Layer.merge` return ordinary layers without the procedure metadata the worker needs.

```ts
const worker = Worker.make(Classify, Metrics);
```

`Worker.from(Analytics)` makes the same worker from a pipeline whose members are all implemented. A worker has two fields:

| Field   | Holds                                                                  |
| ------- | ---------------------------------------------------------------------- |
| `rpcs`  | The `RpcGroup` of its procedures.                                      |
| `layer` | The handler layer. It requires every service the implementations need. |

A worker can host a subset of procedures, for example `Worker.make(EmbedLive)` behind a dedicated HTTP endpoint. A local engine needs every registered procedure. An outbound queue does not route by worker capability: each slot must be able to handle any procedure on its queue.

## Run it in the engine's process

Give the worker to a local engine and the engine to the pipeline:

```ts
const InProcess = Analytics.layer.pipe(
  Layer.provide(LocalPipelineEngine.layerMemory(worker)),
  Layer.provide(ModelLive),
);
```

## Run it in another process

An outbound worker connects to the engine and polls for work, so it needs no listening port. `Worker.run` runs one slot: it acquires an assignment, runs the procedure, renews the assignment while it runs and reports the result, then repeats. It requires the implementations' services and a `Worker.Client`. `WorkerHttp.layer` supplies that client over HTTP:

```ts
const slot = (url: string) =>
  Worker.run(Analytics).pipe(Effect.provide(Layer.merge(ModelLive, WorkerHttp.layer({ url }))));
```

Run several slots to process several assignments at once. A parent that requests a nested call gives up its slot, so even one slot can run the child and then replay the parent. See [Functions](../functions.md).

The engine side needs a queue that hands out assignments. `Assignments.makeMemory(worker.rpcs)` from `@tractorbeam/engine-local/Assignments` returns:

| Field | Use |
| --- | --- |
| `engine` | A `PipelineEngine` layer that sends every function call and delivery to the queue. Provide it to `Analytics.layer`. |
| `layer` | The handlers for `Assignments.Control`, the RPC group slots call. Serve it with `RpcServer`. |
| `run(tag, inputs)` | Submits inputs directly and returns a `Result` per input in order. It bypasses pipeline storage and sharing. Nested calls need a pipeline. If the final attempt gets no reply, the submission fails with `TimeoutError`. |

[packages/e2e/src/Host.ts](../../packages/e2e/src/Host.ts) serves the queue over HTTP, and [Slot.ts](../../packages/e2e/src/Slot.ts) connects a slot to it. From the workspace root, `pnpm --filter @tractorbeam/e2e customer` runs the slot in a separate Node process, and `pnpm --filter @tractorbeam/e2e managed` runs it in the host's process over HTTP.

## Serve it over HTTP

A push worker exposes its procedures as an HTTP endpoint. It doesn't poll the queue or manage execution retries. A forwarding slot can use `WorkerProtocol.take(engine, worker.rpcs, client)` with a flat Effect RPC client for the endpoint. Each `take` acquires, renews and reports one assignment; the forwarder owns the loop.

`WorkerHttp.toHttpEffect` returns an Effect HTTP app, and `WorkerHttp.toWebHandler` returns a Web `Request` handler. Both acquire the handlers in the current scope, so keep the scope open while you serve. With `@effect/platform-node`:

```ts
import { createServer } from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as HttpServer from "effect/http/HttpServer";

const push = Effect.gen(function* () {
  const app = yield* WorkerHttp.toHttpEffect(Analytics);
  const server = yield* HttpServer.HttpServer;
  yield* server.serve(app);
  return yield* Effect.never;
}).pipe(
  Effect.scoped,
  Effect.provide(Layer.merge(ModelLive, NodeHttpServer.layer(createServer, { port: 3000 }))),
);
```

## Current limits

Neither the queue nor the endpoint authenticates callers. Protect both. The host keeps assignments, usage and receipts in memory. Restarting it loses this state, including queued and running work.

### When a slot loses contact

The host grants a slot 30 seconds to report. The slot renews every 10 seconds while the procedure runs and stops renewing before reporting. A renewal extends the grant by 30 seconds from renewal time, never past the function timeout measured from admission. For example, with a 45-second timeout, even a renewal at second 40 cannot extend the grant beyond second 45. Without a timeout a healthy slot can keep renewing indefinitely.

- **Transport:** repeating an accepted `Complete` with the same token and identical result is safe and costs no attempt. `Worker.run` does not automatically resend an uncertain report. It ignores `StaleAssignment` and polls again, but other RPC failures can end the loop. Supervise the slot if it needs to reconnect. A failed renewal interrupts the slot's invocation; it cannot undo external writes.
- **Execution:** expiry cannot stop remote code. The host rejects late results and counts the attempt even if the handler finished. A [function retry](engines.md#function-attempts) gets a fresh token and physical call ID. Without a free slot the retry can wait indefinitely.
- **Delivery:** a missing outbox acknowledgement uses the [delivery budget](outbox.md#when-deliveries-happen). The next attempt keeps the same `deliveryId`.
