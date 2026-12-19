# Worker

A **worker** hosts function and outbox implementations and runs them when an engine asks. Only workers run your code; the engine sends inputs and records results. Each implementation becomes an [Effect RPC](https://effect.website) procedure with its own schemas, so a worker can run in the engine's process or in another one.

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

A worker can host only part of a pipeline, such as `Worker.make(EmbedLive)` on a GPU machine.

## Run it in the engine's process

Give the worker to a local engine and the engine to the pipeline:

```ts
const InProcess = Analytics.layer.pipe(
  Layer.provide(layerMemory(worker)),
  Layer.provide(ModelLive),
);
```

## Run it in another process

An outbound worker connects to the engine and polls for work, so it needs no listening port. `Worker.run` runs one slot: it acquires an assignment, runs the procedure, renews the assignment while it runs and reports the result, then repeats. It requires the implementations' services and a `Worker.Client`. `WorkerHttp.layer` supplies that client over HTTP:

```ts
const slot = (url: string) =>
  Worker.run(Analytics).pipe(Effect.provide(Layer.merge(ModelLive, WorkerHttp.layer({ url }))));
```

Run several slots to process several assignments at once.

The engine side needs a queue that hands out assignments. `Assignments.makeMemory(worker.rpcs)` from `@tractorbeam/engine/Assignments` returns:

| Field | Use |
| --- | --- |
| `engine` | A `PipelineEngine` layer that sends every function call and delivery to the queue. Provide it to `Analytics.layer`. |
| `layer` | The handlers for `Assignments.Control`, the RPC group slots call. Serve it with `RpcServer`. |
| `run(tag, inputs)` | Submits inputs to one procedure directly and waits for the results. |

[packages/e2e/src/Host.ts](../../packages/e2e/src/Host.ts) serves the queue over HTTP, and [Slot.ts](../../packages/e2e/src/Slot.ts) connects a slot to it. From the workspace root, `pnpm --filter @tractorbeam/e2e customer` runs the slot in a separate Node process, and `pnpm --filter @tractorbeam/e2e managed` runs it in the host's process over HTTP.

## Serve it over HTTP

A push worker exposes its procedures as an HTTP endpoint that a forwarding slot calls. `WorkerHttp.toHttpEffect` returns an Effect HTTP app, and `WorkerHttp.toWebHandler` returns a Web `Request` handler for runtimes that take one. Both acquire the handlers in the current scope, so keep the scope open while you serve. With `@effect/platform-node`:

```ts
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

The endpoint does not authenticate callers. Put it behind your own authentication.

## Current limits

- Assignments, grants and receipts live in the host's memory. A host restart loses queued and running work.
- Nothing authenticates slots or signs requests. The examples use loopback HTTP.
- A slot renews every 10 seconds. A grant expires after 30 seconds without renewal or at the execution timeout, whichever comes first. If the budget permits, the engine retries with a fresh physical call ID and token. Repeating a completion report costs no attempt.
