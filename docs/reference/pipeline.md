# Pipeline

A **pipeline** is a named set of declarations: inboxes, functions, views and outboxes. `Pipeline.make` returns an Effect service of the same name. Building its layer registers the pipeline with an engine, and `yield*` gives you the running pipeline.

The examples on this page use the declarations from [Getting started](../getting-started.md).

## Declare a pipeline

```ts
const Analytics = Pipeline.make("Analytics", {
  inboxes: [Failures],
  functions: [Classify],
  views: [],
  outboxes: [Metrics],
});
```

| Member      | Holds                                                                |
| ----------- | -------------------------------------------------------------------- |
| `inboxes`   | Every [Inbox](inbox.md) the pipeline accepts rows into.              |
| `functions` | Every [Fn](fn.md) a query calls, declared or implemented.            |
| `views`     | Optional. Every [View](view.md), including views nothing else reads. |
| `outboxes`  | Every [Outbox](outbox.md), declared or implemented.                  |

List every declaration, even one no outbox reads. The engine fails to register a pipeline whose query reads an inbox or view it doesn't list, and it fails when a listed function or outbox has no implementation.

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
  yield* analytics.append(Failures, "page-1", [{ traceId: "a", message: "Request timed out" }]);
  return yield* analytics.snapshot(totals);
});
```

The service has four operations.

### append

```ts
analytics.append(inbox, batchId, rows): Effect<string, EngineError>
```

Adds `rows` to `inbox` as one batch and returns the ID of the commit that accepted it. Retrying a batch ID within the same pipeline and inbox adds nothing and returns the original commit ID. Distinct batches can contain identical rows; the batch ID identifies the batch, not a business entity.

The engine validates the rows against the inbox schema before it calls any function. A row that fails validation fails the append with `EngineError`, and the batch ID stays unused.

In the current engines, `append` also evaluates every view and outbox, calls the functions they need and sends outbox deliveries before it returns. See [Outbox](outbox.md#when-deliveries-happen).

### collect

```ts
analytics.collect(query): Effect<rows, EngineError | SchemaError>
```

Evaluates a one-off query over the pipeline's inboxes and views and returns its rows. It can call functions. Calls reuse recorded outcomes and record new ones, as continuous queries do. `collect` publishes no view and sends no delivery. Reading an inbox or view the pipeline doesn't list fails with `EngineError`.

```ts
const timeouts = Effect.gen(function* () {
  const analytics = yield* Analytics;
  return yield* analytics.collect(
    Query.from(Failures)
      .where((f) => eq(Classify.call(f.message), "timeout"))
      .select((f) => ({ traceId: f.traceId })),
  );
});
```

### snapshot

```ts
analytics.snapshot(query): Effect<{ frontier: string; rows }, EngineError | SchemaError>
```

Reads an installed result without calling any function. A query is installed when it is a view's query or an outbox query declared with `.materialize()`. Pass the same query object: `analytics.snapshot(totals)`, or a view's `.query`, as in `analytics.snapshot(Timeouts.query)` on the [View](view.md) page. Any other query fails with `EngineError`; use `collect` for those.

Rows have no defined order. The `frontier` is an opaque position you can pass to `subscribe`.

### subscribe

```ts
analytics.subscribe(query, after): Stream<{ frontier: string; changes }, EngineError | SchemaError | InvalidFrontier>
```

Streams the net changes to an installed query after a `frontier`. Each frame holds `Insert` and `Remove` changes, one per row occurrence, and the frontier it reaches. Applying a frame to the rows at its preceding frontier gives the rows at its own frontier. A frame can combine several commits, but never splits a replacement.

```ts
const firstChange = Effect.gen(function* () {
  const analytics = yield* Analytics;
  const start = yield* analytics.snapshot(totals);
  yield* analytics.append(Failures, "page-3", [{ traceId: "d", message: "Disk full" }]);
  return yield* analytics.subscribe(totals, start.frontier).pipe(Stream.take(1), Stream.runCollect);
});
```

The stream does not end on its own. A frontier from another query, or one the engine no longer has, fails with `InvalidFrontier`.

Net changes can cancel out: a row inserted and removed between two frames does not appear. When every event matters, append each event as its own row with an explicit identity and query those rows.

## Errors

| Error | Raised when |
| --- | --- |
| `EngineError` | Registration fails, a row fails its inbox schema, a query reads an unknown input, an outbox delivery fails, or storage fails. `cause` holds the detail. |
| `SchemaError` | A result does not decode with the query's schema. |
| `InvalidFrontier` | `subscribe` receives a frontier the engine cannot resume from. |
