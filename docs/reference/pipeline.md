# Pipeline

A **pipeline** brings together the data you receive, the functions you run and the results you want to read or deliver. For a failure dashboard, you'd use [`send`](#send) to append new failures, [`snapshot`](#snapshot) to load the current totals and [`subscribe`](#subscribe) to update the screen. To investigate a spike without adding another chart, run a one-off [`query`](#query).

The engine can accept a failure before the classifier has answered. Which [progress check](../concepts/execution-and-recovery.md) you need depends on what you want to do next:

| Question | What to check |
| --- | --- |
| Did the engine accept the input? | `send` returns a receipt after the input commits. |
| Has processing caught up? | `receipt.await` waits through this batch, including automatic delivery retries. |
| Did every call succeed? | Inspect [function outcomes](fn.md#inspect-missing-results). A successful wait can include failed calls. |

## Declare a pipeline

`Pipeline.make` returns an Effect service. Building its layer registers the pipeline with an engine, and `yield*` gives you the running pipeline. The examples use the [failure dashboard](../../examples/failures/Failures.ts).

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

List every declaration, including functions used only in one-off queries or nested calls. If the pipeline won't start, check where it failed:

- **At declaration**, `Pipeline.make` checks two sets of names. Functions and outboxes must have unique names within the first set. Inboxes, views and history tables for functions and outboxes must have unique names within the second. A duplicate in either set throws an error.
- **At registration**, missing inputs and cyclic view or execution dependencies fail with `EngineError`. If the worker lacks an implementation for a function or outbox, registration fails with a defect even if no query uses it yet.

The name identifies the pipeline's state within an engine. Two pipelines with different names never share inbox rows, receipts or outcomes. Building the layer again against the same storage reopens the pipeline with that name.

## Provide an engine

When every function and outbox is implemented, pass the pipeline to `LocalPipelineEngine` from `@tractorbeam/sdk`. It provides the layer for you:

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

Both examples keep state in memory. To keep your results across restarts, [use SQLite](engines.md#choose-local-storage).

## Use the running pipeline

To read totals that account for processing through the batch you just sent, wait for its receipt before taking the snapshot:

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

`send` returns a receipt when the engine commits the input. Within one pipeline and inbox, the first valid submission of a batch ID wins.

| What happened? | What to send next |
| --- | --- |
| You lost the reply. | Retry with the same ID. If the first batch committed, you get the original `receipt.id` without appending rows again. |
| The same failure occurred again. | Use a new ID to count another occurrence, even if the rows are identical. |
| You need to correct an accepted batch. | Append a new revision with a new ID. Reusing the old ID with different valid rows returns the original receipt ID and ignores the new rows. |
| The engine rejected invalid input with `EngineError`. | Fix the rows and try again. Validation doesn't consume a new ID. |

`yield* receipt.await` waits for outstanding work through this batch, including downstream calls and deliveries. If you send A and then B, A can finish while B is running. B waits for both. Keep the layer open to send continuously without awaiting each receipt.

A successful wait means processing finished, not that every function returned a value. Inspect [function outcomes](../functions.md) for typed failures and indeterminate calls.

If a delivery from A needs another attempt, both receipts keep waiting through automatic retries. If it [exhausts its attempts](outbox.md#failed-deliveries), both waits fail with `EngineError` whose `cause` is `Outbox.Undeliverable`. Neither input rolls back. A failed delivery from B doesn't affect A's receipt.

### query

Use `query` when you want an answer for the inbox rows present when you start. New arrivals don't extend the evaluation, even if you're continuously sending data.

By default `query` waits for the result. To do other work while it runs, pass `{ wait: false }` and await the returned handle when you're ready. You can await it repeatedly within the engine's scope.

```ts
const evaluateTotals = Effect.gen(function* () {
  const analytics = yield* Analytics;
  const evaluation = yield* analytics.query(totals, { wait: false });
  return yield* evaluation.await;
});
```

For example, to investigate a spike, ask which traces timed out. The result rows stay private to this evaluation, but `Classify` can reuse recorded answers and run for messages it hasn't seen. Views and outboxes over execution history see those calls. Reading an inbox or view the pipeline doesn't list fails with `EngineError`.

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
analytics.snapshot(view): Effect<{ cursor: string; rows }, EngineError | SchemaError>
```

Use `snapshot` to show a dashboard immediately, even while classification is running. It reads the available rows of a registered [view](view.md) without calling any function or waiting for pending work. A snapshot just after `send` can omit messages still awaiting classification.

The engine looks up the view by name. An unknown name fails with `EngineError` even if its query matches a registered view or outbox. Use `analytics.query(totals)` to evaluate a query directly.

Rows have no defined order. The `cursor` is an opaque string marking the position of this snapshot. Pass it unchanged to `subscribe` on the same view. Don't parse it or compare cursors to decide which result is newer.

### subscribe

```ts
analytics.subscribe(view, after): Stream<{ cursor: string; changes }, EngineError | SchemaError | InvalidCursor>
```

The totals might change between loading the dashboard and starting the subscription. Pass the snapshot's `cursor` as `after` so the stream includes the net changes to that view since the snapshot.

Each **frame** contains a group of `Insert` and `Remove` changes, one per row occurrence, and a new cursor. Apply the whole group before saving the cursor. If you save it halfway through a replacement and then reconnect, you could miss the new row. A frame can combine several commits, but never splits a replacement.

A frame can have an empty `changes` array, for example while classification is running. To wait for the first visible change on a fresh pipeline, filter those frames out:

```ts
import * as Stream from "effect/Stream";

const firstChange = Effect.gen(function* () {
  const analytics = yield* Analytics;
  const start = yield* analytics.snapshot(Totals);
  yield* analytics.send(Failures, "page-3", [{ traceId: "d", message: "Disk full" }]);
  return yield* analytics.subscribe(Totals, start.cursor).pipe(
    Stream.filter((frame) => frame.changes.length > 0),
    Stream.take(1),
    Stream.runCollect,
  );
});
```

The example stops after one visible change because the stream doesn't end on its own. For a live dashboard, save each cursor with the state it represents, even for empty frames. Resume from that cursor on the same view and storage.

Even if SQLite preserves your results across a restart, an old cursor may no longer be available. If the stream fails with `InvalidCursor`, replace your state with a fresh snapshot and subscribe from there.

Net changes can cancel out: a row inserted and removed between two frames does not appear. When every event matters, append each event as its own row with an explicit identity and query those rows. See [Changing results](../changes.md).

## Errors

| Error | Raised when |
| --- | --- |
| `EngineError` | A row fails its inbox schema, a query reads an unknown input, an outbox delivery exhausts its attempts, or storage fails. `cause` holds the detail. |
| `SchemaError` | A result does not decode with the query's schema. |
| `InvalidCursor` | `subscribe` receives a cursor the engine cannot resume from. |
