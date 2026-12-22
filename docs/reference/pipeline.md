# Pipeline

A **pipeline** brings together the data you receive, the functions you run and the results you want to read or deliver. For a failure dashboard, use [`evaluate`](#evaluate) to insert new failures or run a one-off query to investigate a spike. Use [`snapshot`](#snapshot) to load the current totals and [`subscribe`](#subscribe) to update the screen.

The engine can accept a failure before the classifier has answered. Which [progress check](../concepts/execution-and-recovery.md) you need depends on what you want to do next:

| Question | What to check |
| --- | --- |
| Did the engine accept the input? | Evaluate the insert with `wait: false` to return as soon as the input commits. |
| Has processing caught up? | Evaluate the insert with the default `wait: true`, or run `yield* evaluation` if you chose `wait: false`. |
| Did every call succeed? | Inspect [function outcomes](fn.md#inspect-missing-results). A successful wait can include failed calls. |

## Declare a pipeline

`Pipeline.make` returns an Effect service. Building its layer registers the pipeline with an engine, and `yield*` gives you the running pipeline. The examples use the [failure dashboard](../../examples/failures/src/Failures.ts).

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

The name identifies the pipeline's state within an engine. Two pipelines with different names never share inbox rows, batch history or outcomes. Building the layer again against the same storage reopens the pipeline with that name. If one engine provides the same declaration to several parts of your application, they share one running pipeline. Building a different declaration under a name the engine is already running fails with a defect.

## Provide an engine

When every function and outbox is implemented, pass the pipeline to `LocalPipelineEngine` from `@tractorbeam/sdk`. It provides the layer for you:

```ts
import { SqliteClient } from "@effect/sql-sqlite-node";

const Live = LocalPipelineEngine.layerSql(Analytics).pipe(
  Layer.provide([ModelLive, SqliteClient.layer({ filename: ":memory:" })]),
);
```

When you assemble a [Worker](worker.md) separately, provide the engine to the pipeline's layer instead:

```ts
const worker = Worker.make(Classify, Metrics);
const FromWorker = Analytics.layer.pipe(
  Layer.provide(LocalPipelineEngine.layerSql(worker)),
  Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
  Layer.provide(ModelLive),
);
```

Both examples keep state in memory. To keep your results across restarts, [choose persistent storage](engines.md#choose-local-storage).

## Use the running pipeline

### evaluate

To read totals that include processing through a new batch, evaluate an insert before taking the snapshot:

```ts
const program = Effect.gen(function* () {
  const analytics = yield* Analytics;
  const batch = Failures.insert([{ traceId: "a", message: "Request timed out" }]);
  yield* analytics.evaluate(batch, { id: "page-1" });
  return yield* analytics.snapshot(Totals);
});
```

`Pipeline.Statement` is either an inbox insert or a query. Building a statement does no work. `evaluate` runs it and waits for the result by default.

| Statement | `wait: true` (default) | `wait: false` |
| --- | --- | --- |
| `Failures.insert(rows)` | Returns `void` after processing through the batch, including downstream calls. Its deliveries are in the outbox, but the destination may not have them yet. | Returns a `Pipeline.Evaluation` after the engine commits the input. `yield* evaluation` waits for processing and returns `void`. |
| `totals` (a query) | Returns the result rows. | Starts the query and returns a `Pipeline.Evaluation`. `yield* evaluation` returns the rows. |

Only inserts require an `id` option, and only their evaluations expose `evaluation.id`.

An evaluation is an Effect that waits for work you've already started. Within the engine's scope, you can `yield*` the same evaluation as many times as you need. For example, if more failures arrive while you're reading a report, yielding the evaluation again gives you the same report. To include the new failures, run `yield* analytics.evaluate(totals)` again.

#### Insert a batch

To keep accepting input while the classifier runs, keep the layer open and pass `wait: false`:

```ts
const accept = Effect.gen(function* () {
  const analytics = yield* Analytics;
  const batch = Failures.insert([{ traceId: "b", message: "Permission denied" }]);
  return yield* analytics.evaluate(batch, { id: "page-2", wait: false });
});
```

Within one pipeline and inbox, the first valid submission of a batch ID wins.

| What happened? | What to send next |
| --- | --- |
| You lost the reply. | Retry with the same ID. If the first batch committed, you can wait for it without appending rows again. |
| The same failure occurred again. | Use a new ID to count another occurrence, even if the rows are identical. |
| You need to correct an accepted batch. | Append a new revision with a new ID. Reusing the old ID with different valid rows ignores the new rows. |
| The engine rejected invalid input with `EngineError`. | Fix the rows and try again. Validation doesn't consume a new ID. |

If you insert A and then B, A can finish while B is running. B waits for both. If A needs a call that B requested first, A waits for that call too. This boundary is the same whether you wait immediately or later with `yield* evaluation`.

A wait ends once the changes are recorded in the pipeline's [outboxes](outbox.md). Tractorbeam then writes them to each destination, retrying if it needs to. That means a search index or dashboard can be a moment behind when the wait returns. If your next step reads from the destination, [wait for the deliveries](outbox.md#wait-for-the-destination) first.

A successful wait means processing finished, not that every function returned a value. Inspect [function outcomes](../functions.md) for typed failures and indeterminate calls.

A destination that is slow or unavailable doesn't hold up or fail the wait. To find out whether a write succeeded, [inspect the deliveries](outbox.md#inspect-deliveries).

#### Run a query

Evaluating a query captures the inbox rows present when you start. New arrivals don't extend the evaluation, even if you wait for the rows later:

```ts
const evaluateTotals = Effect.gen(function* () {
  const analytics = yield* Analytics;
  const evaluation = yield* analytics.evaluate(totals, { wait: false });
  return yield* evaluation;
});
```

For example, to investigate a spike, ask which traces timed out. The result rows stay private to this evaluation, but `Classify` can reuse recorded answers and run for messages it hasn't seen. Views and outboxes over execution history see those calls. Reading an inbox or view the pipeline doesn't list fails with `EngineError`.

```ts
const timeouts = Effect.gen(function* () {
  const analytics = yield* Analytics;
  return yield* analytics.evaluate(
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

Use `snapshot` to show a dashboard immediately, even while classification is running. It reads the available rows of a registered [view](view.md) without calling any function or waiting for pending work. A snapshot just after an insert with `wait: false` can omit messages still awaiting classification.

On a new pipeline, every view is empty until the engine accepts the first insert into any of its inboxes. This includes a view that counts all rows: its snapshot has no rows at first, then always has one. To get a count of zero before any data arrives, evaluate the query directly.

The engine looks up the view by name. An unknown name fails with `EngineError` even if its query matches a registered view or outbox. Use `analytics.evaluate(totals)` to evaluate a query directly.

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
  const batch = Failures.insert([{ traceId: "d", message: "Disk full" }]);
  yield* analytics.evaluate(batch, { id: "page-3", wait: false }).pipe(Effect.asVoid);
  return yield* analytics.subscribe(Totals, start.cursor).pipe(
    Stream.filter((frame) => frame.changes.length > 0),
    Stream.take(1),
    Stream.runCollect,
  );
});
```

The example stops after one visible change because the stream doesn't end on its own. For a live dashboard, save each cursor with the state it represents, even for empty frames. Resume from that cursor on the same view and storage.

An engine can preserve your results across a restart without retaining every cursor. If the stream fails with `InvalidCursor`, replace your state with a fresh snapshot and subscribe from there.

Net changes can cancel out: a row inserted and removed between two frames does not appear. When every event matters, append each event as its own row with an explicit identity and query those rows. See [Changing results](../changes.md).

## Errors

| Error | Raised when |
| --- | --- |
| `EngineError` | A row fails its inbox schema, a query reads an unknown input, a handler throws, or storage fails. `cause` holds the detail. |
| `SchemaError` | A result does not decode with the query's schema. |
| `InvalidCursor` | `subscribe` receives a cursor the engine cannot resume from. |
