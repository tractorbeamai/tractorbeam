# Pipeline

A **pipeline** ties the data you receive to the results your application reads and delivers. Give it a stable name so you can reopen its state. Use `send` to append facts, `query` to ask a one-off question, and `snapshot` and `subscribe` to load a view and keep a client up to date.

`Pipeline.make` returns an Effect service. Building its layer registers the pipeline with an engine, and `yield*` gives you the running pipeline. The examples use the failure dashboard from [Getting started](../getting-started.md).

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

List every declaration, including functions used only in one-off queries or nested calls. `Pipeline.make` throws if two procedures (functions and outboxes) share a name or two relations (inboxes, views and function history tables) share a name. At registration, missing inputs and cyclic view or execution dependencies fail with `EngineError`. A missing worker procedure is a defect, even for an unused declaration.

The name identifies the pipeline's state within an engine. Two pipelines with different names never share inbox rows, receipts or outcomes. Check [storage and recovery](engines.md#storage-and-recovery) before relying on that state across restarts.

## Provide an engine

`Analytics.layer` needs a `PipelineEngine`. When every function and outbox is implemented, pass the pipeline to the engine, which provides the layer for you:

```ts
const Live = LocalPipelineEngine.layerMemory(Analytics).pipe(Layer.provide(ModelLive));
```

When you assemble a [Worker](worker.md) separately, provide the engine to the pipeline's layer instead:

```ts
const worker = Worker.make(Classify, Metrics);
const FromWorker = Analytics.layer.pipe(
  Layer.provide(LocalPipelineEngine.layerMemory(worker)),
  Layer.provide(ModelLive),
);
```

[Engines](engines.md) explains how to configure storage and workers for `LocalPipelineEngine`.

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

`send` returns when the engine commits the input. Within one pipeline and inbox, the first valid submission of a batch ID wins. Reusing it with different valid rows returns the original `receipt.id` and ignores the new rows. Use a new ID to append another occurrence of the same row. Invalid input fails with `EngineError` without consuming a new ID.

`yield* receipt.await` waits for outstanding work through this batch, including downstream calls and deliveries. If you send A and then B, A can finish while B is running. B waits for both. Keep the layer open to send continuously without awaiting each receipt.

A successful wait means processing finished, not that every function returned a value. Inspect [function outcomes](../functions.md) for typed failures and indeterminate calls. A [delivery failure](outbox.md#when-deliveries-happen) can fail the wait without rolling back the input. Resend the same batch ID to get a fresh wait.

### query

`query` runs a plan against the inbox rows present when it starts. It waits for rows by default. Pass `{ wait: false }` to start the same work and get a handle immediately.

```ts
const evaluateTotals = Effect.gen(function* () {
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

Reads a registered [view](view.md) by name without calling any function or waiting for pending work. For example, a snapshot just after `send` can omit messages still awaiting classification. An unknown view name fails with `EngineError` even if its query matches a registered view or outbox. Use `analytics.query(totals)` to evaluate a query directly.

Rows have no defined order. The `frontier` is an opaque position you can pass to `subscribe`.

### subscribe

```ts
analytics.subscribe(view, after): Stream<{ frontier: string; changes }, EngineError | SchemaError | InvalidFrontier>
```

Streams net changes to a registered view after a `frontier`. Each frame holds `Insert` and `Remove` changes, one per row occurrence, and the frontier it reaches. Applying a frame to the rows at its preceding frontier gives the rows at its own frontier. A frame can combine several commits, but never splits a replacement.

A frame can have an empty `changes` array, for example while classification is running. To wait for the first visible change on a fresh pipeline, filter those frames out:

```ts
import * as Stream from "effect/Stream";

const firstChange = Effect.gen(function* () {
  const analytics = yield* Analytics;
  const start = yield* analytics.snapshot(Totals);
  yield* analytics.send(Failures, "page-3", [{ traceId: "d", message: "Disk full" }]);
  return yield* analytics.subscribe(Totals, start.frontier).pipe(
    Stream.filter((frame) => frame.changes.length > 0),
    Stream.take(1),
    Stream.runCollect,
  );
});
```

The stream does not end on its own. Save each frontier with the state it represents, even for empty frames. Resume from that frontier on the same view and storage. If the frontier is malformed, belongs to a different relation or names an unavailable version, the stream fails with `InvalidFrontier`. Replace your state with a fresh snapshot and subscribe from there.

Net changes can cancel out: a row inserted and removed between two frames does not appear. When every event matters, append each event as its own row with an explicit identity and query those rows. See [Changing results](../changes.md).

## Errors

| Error | Raised when |
| --- | --- |
| `EngineError` | A row fails its inbox schema, a query reads an unknown input, an outbox delivery fails, or storage fails. `cause` holds the detail. |
| `SchemaError` | A result does not decode with the query's schema. |
| `InvalidFrontier` | `subscribe` receives a frontier the engine cannot resume from. |
