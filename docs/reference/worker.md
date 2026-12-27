# Worker

A **worker** runs your functions and writes to your destinations. If a classifier needs a model that only your private network can reach, you can run the worker there without changing the query that calls it.

To choose [where to run a worker](../concepts/engines-and-workers.md), first check that it can reach the services your handlers need. Then check which side can open a connection:

| What you need | Where to run the worker | What you manage |
| --- | --- | --- |
| Direct access to dependencies | [In the engine's process](#run-it-in-the-engines-process) | Supply the services your handlers use. |
| Outbound connections only | [A separate process](#run-it-in-another-process) that polls for work | Authenticate access to the queue and restart the polling loop if it exits. |
| A platform that starts code on request | [An HTTP handler](#serve-it-over-http) | Give the engine access to the handler and authenticate requests. |

Neither the assignment host nor the HTTP handler authenticates callers. Protect both endpoints. Anyone who can request an assignment can receive its inputs.

The examples use `LocalPipelineEngine`, `Worker` and `WorkerHttp` from `@tractorbeam/pipelines` and the [failure dashboard](../../examples/failures/src/Failures.ts).

## Make a worker

Give `Worker.make` the implementations the worker will run, either `toLayer` results or declarations with an inline implementation. This worker can both classify a failure and deliver the updated metrics:

```ts
const worker = Worker.make(Classify, Metrics);
```

If the pipeline includes implementations for all its functions and outboxes, `Worker.from(Analytics)` makes the same worker. Give each function and outbox a unique name so the worker knows which implementation to run.

Assemble the worker before providing dependencies. `Worker.make` needs the names and schemas on the original implementations. `Layer.provide` and `Layer.merge` return ordinary layers without that information.

**Can different workers run different functions?** A dedicated HTTP endpoint can run just one function, such as `Worker.make(EmbedLive)`. A local engine needs implementations for every function and outbox in the pipeline. Workers that poll the same queue can receive any assignment, so each of them needs the full set of implementations too.

## Run it in the engine's process

Give the worker to a local engine and the engine to the pipeline:

```ts
import { SqliteClient } from "@effect/sql-sqlite-node";

const InProcess = Analytics.layer.pipe(
  Layer.provide(LocalPipelineEngine.layerSql(worker)),
  Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
  Layer.provide(ModelLive),
);
```

Run `pnpm --filter @tractorbeam/pipelines local` from the workspace root to try an in-process worker.

## Run it in another process

An outbound worker connects to the engine and polls for work, so it needs no listening port. Give it the URL of the engine's assignment queue. `WorkerHttp.layer` supplies the `Worker.Client` that talks to the queue, and `ModelLive` supplies the service the classifier needs:

```ts
const runWorker = (url: string) =>
  Worker.run(Analytics).pipe(Effect.provide(Layer.merge(ModelLive, WorkerHttp.layer({ url }))));
```

Each `Worker.run` handles one assignment at a time. Run several copies if your service can handle several requests at once. A function waiting for a [child call](../concepts/replay-and-retry.md) can finish even if you run just one copy.

To try this locally, run `pnpm --filter @tractorbeam/pipelines customer` from the workspace root. The example starts a host and runs the worker in a separate Node.js process. Use `pnpm --filter @tractorbeam/pipelines managed` to try the same HTTP connection with both in one process.

## Serve it over HTTP

Pass `WorkerHttp.layerProtocol` as the second argument to `LocalPipelineEngine.layerSql`. The engine enforces resource limits and sends each batch directly to that endpoint. Supply the model where the worker runs.

```ts
import * as FetchHttpClient from "effect/http/FetchHttpClient";

const protocol = WorkerHttp.layerProtocol({ url: "http://localhost:3000" });
const Engine = LocalPipelineEngine.layerSql(Analytics, protocol).pipe(
  Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
  Layer.provide(FetchHttpClient.layer),
);
```

For a private endpoint, supply an HTTP client that has access to it. The [Cloudflare example](../../examples/cloudflare-push-workers/README.md) shows how an engine in a Durable Object reaches a private Worker over a service binding. For a public endpoint, authenticate each request. The [Vercel example](../../examples/vercel-worker/README.md) shares a generated secret between the engine and a Vercel Function. The [Modal example](../../examples/modal-worker/README.md) runs an open model on a GPU and allows for its cold starts.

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

The polling examples use an in-memory host built with private SDK modules. Restarting that host loses inbox records, recorded answers and outstanding assignments. There is no public polling host constructor. For [restart recovery](engines.md#storage-and-recovery), use persistent storage with an in-process worker or a direct HTTP connection.

### When a worker disconnects

If the connection drops while a function is running, Tractorbeam may have no way to tell whether the function finished. The original request may already have reached your provider. A timeout can't cancel a charge or undo a write.

A `502`, `503` or `504` response counts as a lost connection, because a gateway can return one while your function keeps running. So do Cloudflare's `520` to `524`, such as the `524` it returns when a worker takes longer than 125 seconds to reply. The attempt counts, and the engine tries again if the retry policy allows it. Any other HTTP error, such as `401` or `500`, leaves the call [`Stopped`](fn.md#inspect-missing-results) until you fix the endpoint and reopen the pipeline.

An outbound worker retries a lost renewal or completion acknowledgement with the same assignment token. Resending a result doesn't invoke the handler again. Supervise `Worker.run` so you can restart it if a connection error ends the loop. Without an available worker, pending calls can wait indefinitely, even when you set a function timeout.

### What the host retries

An attempt counts even if the worker never reports a result. If the [function's retry policy](engines.md#function-attempts) allows another attempt, your code may run again. For example, if a function creates a record in another system, give that system a stable identifier so it can recognize a repeated request.

An outbox handler runs the write without suspending for child functions. If a write needs a model result, request it in the outbox's query. A missing acknowledgement counts against the [outbox's retry budget](outbox.md#configure-retries). The next attempt keeps the same `deliveryId`.
