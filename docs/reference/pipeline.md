# Pipeline

A **pipeline** is a named set of declarations: inboxes, functions, views and outboxes. `Pipeline.make` returns an Effect service of the same name. Building its layer registers the pipeline with an engine, and `yield*` gives you the running pipeline.

The examples on this page use the declarations from [Getting started](../getting-started.md).

## Declare a pipeline

```ts
const Analytics = Pipeline.make("Analytics", {
  inboxes: [Failures],
  functions: [Classify],
  views: [Totals],
  outboxes: [Metrics],
});
```

| Member      | Holds                                                                |
| ----------- | -------------------------------------------------------------------- |
| `inboxes`   | Every [Inbox](inbox.md) the pipeline accepts rows into.              |
| `functions` | Every [Fn](fn.md) a query calls, declared or implemented.            |
| `views`     | Optional. Every [View](view.md), including views nothing else reads. |
| `outboxes`  | Every [Outbox](outbox.md), declared or implemented.                  |

List every declaration, even one no outbox reads. The local engines treat missing inputs, cyclic views and missing worker procedures as defects when building the pipeline layer.

The name identifies the pipeline's state within an engine. Two pipelines with different names never share inbox rows, receipts or outcomes. Building the layer again against the same storage reopens the pipeline with that name.

## Provide an engine

`Analytics.layer` needs a `PipelineEngine`. When every function and outbox is implemented, pass the pipeline to the engine, which provides the layer for you:

```ts
const Live = layerMemory(Analytics).pipe(Layer.provide(ModelLive));
```

When the implementations live in a separate [Worker](worker.md), provide the engine to the pipeline's layer instead:

```ts
const worker = Worker.make(Classify, Metrics);
const FromWorker = Analytics.layer.pipe(Layer.provide(layerMemory(worker)));
```

[Engines](engines.md) lists the engines.

## Use the running pipeline

```ts
const program = Effect.gen(function* () {
  const analytics = yield* Analytics;
  const receipt = yield* analytics.send(Failures, "page-1", [
    { traceId: "a", message: "Request timed out" },
  ]);
  yield* receipt.await;
  return yield* analytics.snapshot(Totals);
});
```

### send

```ts
analytics.send(inbox, batchId, rows): Effect<Receipt, EngineError>
```

`send` returns when the engine commits the input. Retrying a batch ID within the same pipeline and inbox adds nothing and returns the original `receipt.id`. Distinct batches can contain identical rows.

Invalid input fails with `EngineError` and leaves the batch ID unused. A worker or [destination](outbox.md#when-deliveries-happen) can fail after acceptance. `yield* receipt.await` waits for outstanding work through this batch, including downstream calls and deliveries. If you send A and then B, A can finish while B is still running. B waits for both. Continuous producers can keep the pipeline layer open and send without awaiting each receipt.

### query

`query` runs a plan against the inbox rows present when it starts. It waits for rows by default. Pass `{ wait: false }` to start the same work and get a handle immediately.

```ts
const program = Effect.gen(function* () {
  const analytics = yield* Analytics;
  const evaluation = yield* analytics.query(totals, { wait: false });
  return yield* evaluation.await;
});
```

Later inputs do not extend the evaluation. You can await the handle repeatedly within the engine's scope. A query can run expensive functions, reuse outcomes and record new ones. Its rows stay private. Installed views and outboxes over execution history see those calls. Reading an inbox or view the pipeline doesn't list fails with `EngineError`.

```ts
const timeouts = Effect.gen(function* () {
  const analytics = yield* Analytics;
  return yield* analytics.query(
    Query.from(Failures)
      .where((f) => eq(Classify.call(f.message), "timeout"))
      .select((f) => ({ traceId: f.traceId })),
  );
});
```

### snapshot

```ts
analytics.snapshot(view): Effect<{ frontier: string; rows }, EngineError | SchemaError>
```

Reads a registered [view](view.md) by name without calling any function. A snapshot can include pending work. An unknown view name fails with `EngineError` even if its query matches a registered view or outbox. Use `analytics.query(totals)` to evaluate a query directly.

Rows have no defined order. The `frontier` is an opaque position you can pass to `subscribe`.

### subscribe

```ts
analytics.subscribe(view, after): Stream<{ frontier: string; changes }, EngineError | SchemaError | InvalidFrontier>
```

Streams net changes to a registered view after a `frontier`. Each frame holds `Insert` and `Remove` changes, one per row occurrence, and the frontier it reaches. Applying a frame to the rows at its preceding frontier gives the rows at its own frontier. A frame can combine several commits, but never splits a replacement.

```ts
const firstChange = Effect.gen(function* () {
  const analytics = yield* Analytics;
  const start = yield* analytics.snapshot(Totals);
  yield* analytics.send(Failures, "page-3", [{ traceId: "d", message: "Disk full" }]);
  return yield* analytics.subscribe(Totals, start.frontier).pipe(Stream.take(1), Stream.runCollect);
});
```

The stream does not end on its own. Resume from the same view's frontier. If the engine cannot resume, it fails with `InvalidFrontier`.

Net changes can cancel out: a row inserted and removed between two frames does not appear. When every event matters, append each event as its own row with an explicit identity and query those rows.

## Errors

| Error | Raised when |
| --- | --- |
| `EngineError` | A row fails its inbox schema, a query reads an unknown input, an outbox delivery fails, or storage fails. `cause` holds the detail. |
| `SchemaError` | A result does not decode with the query's schema. |
| `InvalidFrontier` | `subscribe` receives a frontier the engine cannot resume from. |
