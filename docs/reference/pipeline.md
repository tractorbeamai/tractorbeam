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

| Member | Holds |
| --- | --- |
| `inboxes` | Every [Inbox](inbox.md) the pipeline accepts rows into. |
| `functions` | Every [Fn](fn.md) a query or another function calls, declared or implemented. |
| `views` | Every [View](view.md), including views nothing else reads. |
| `outboxes` | Every [Outbox](outbox.md), declared or implemented. |
| `resources` | Every [Resource](engines.md#share-a-quota-across-functions) a function uses or a query reads. Keep one listed after its last function is gone if you still want to read its history. |

Leave out any list that would be empty. A pipeline that only receives rows and answers queries needs just `inboxes`.

List every declaration, including functions used only in one-off queries or nested calls. If the pipeline won't start, check where it failed:

- **At declaration**, `Pipeline.make` checks two sets of names. Functions and outboxes must have unique names within the first set. Inboxes, views and history tables for functions, outboxes and resources must have unique names within the second. A duplicate in either set throws an error.
- **At registration**, missing inputs and cyclic view or execution dependencies fail with `EngineError`. Registration also compares the pipeline with its worker, and fails with a defect if they disagree, even if no query uses the function yet. The message names the problem:
  - The worker doesn't implement a function or outbox.
  - The pipeline and the worker each declare a function or outbox of that name. Import one declaration in both.
  - A function uses a resource that the pipeline doesn't list.

The name identifies the pipeline's state within an engine. Two pipelines with different names never share inbox rows, record keys or outcomes. Building the layer again against the same storage reopens the pipeline with that name. If one engine provides the same declaration to several parts of your application, they share one running pipeline. Building a different declaration under a name the engine is already running fails with a defect.

Leaving out a function that another function calls is a [type error](fn.md#call-children-and-use-fnall) when the pipeline includes its implementations.

## Provide an engine

When every function and outbox is implemented, pass the pipeline to `LocalPipelineEngine` from `@tractorbeam/pipelines`. It provides the layer for you:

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
  yield* analytics.evaluate(batch);
  return yield* analytics.snapshot(Totals);
});
```

`Pipeline.Statement` is either an inbox insert or a query. Building a statement does no work. `evaluate` runs it and waits for the result by default.

| Statement | `wait: true` (default) | `wait: false` |
| --- | --- | --- |
| `Failures.insert(rows)` | Returns `void` after processing through the batch, including downstream calls. Its deliveries are in the outbox, but the destination may not have them yet. | Returns a `Pipeline.Evaluation` after the engine commits the input. `yield* evaluation` waits for processing and returns `void`. |
| `totals` (a query) | Returns the result rows. | Starts the query and returns a `Pipeline.Evaluation`. `yield* evaluation` returns the rows. |

Only insert evaluations expose `evaluation.id`, such as `Failures/4`. It names the inbox and the position of the insert you're waiting for, so it's unique only within one pipeline's database. An empty insert has no position of its own and uses the last one. The [inbox key](inbox.md#identify-a-record) determines whether a row is new.

An evaluation is an Effect that waits for work you've already started. Within the engine's scope, you can `yield*` the same evaluation as many times as you need. For example, if more failures arrive while you're reading a report, yielding the evaluation again gives you the same report. To include the new failures, run `yield* analytics.evaluate(totals)` again.

#### Insert a batch

To keep accepting input while the classifier runs, keep the layer open and pass `wait: false`:

```ts
const accept = Effect.gen(function* () {
  const analytics = yield* Analytics;
  const batch = Failures.insert([{ traceId: "b", message: "Permission denied" }]);
  return yield* analytics.evaluate(batch, { wait: false });
});
```

The engine validates the whole insert before accepting any rows. If validation fails, fix the rows and try again. No keys have been claimed.

With a keyed inbox, you can retry any subset of the records or send them alongside new ones. The engine commits all new records together. If every key is already present, you get the evaluation for the latest commit among those records. Without a key, a retry appends every row again.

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
analytics.snapshot(view): Effect<rows, EngineError | SchemaError>
```

Use `snapshot` to show a dashboard immediately, even while classification is running. It reads the available rows of a registered [view](view.md) without calling any function or waiting for pending work. A snapshot just after an insert with `wait: false` can omit messages still awaiting classification.

The engine looks up the view by name. An unknown name fails with `EngineError` even if its query matches a registered view or outbox. Use `analytics.evaluate(totals)` to evaluate a query directly.

Rows have no defined order.

### subscribe

```ts
analytics.subscribe(view): Stream<changes, EngineError | SchemaError>
```

Use `subscribe` to keep a dashboard up to date without reloading it. The stream first gives you every current row as an `Insert`, then the changes as they happen. Start from an empty list and apply each group, and you won't miss a change between loading the rows and following them.

Each group contains `Insert` and `Remove` changes, one per row occurrence. Apply the whole group before showing the result. A group can combine several commits, but never splits a replacement. The first group is empty if the view has no rows yet. Later groups always contain a change.

To wait for the first visible change on a fresh pipeline, filter out the empty group:

```ts
import * as Stream from "effect/Stream";

const firstChange = Effect.gen(function* () {
  const analytics = yield* Analytics;
  const batch = Failures.insert([{ traceId: "d", message: "Disk full" }]);
  yield* analytics.evaluate(batch, { wait: false }).pipe(Effect.asVoid);
  return yield* analytics.subscribe(Totals).pipe(
    Stream.filter((changes) => changes.length > 0),
    Stream.take(1),
    Stream.runCollect,
  );
});
```

The example stops after one group because the stream doesn't end on its own.

A subscription can't resume. If your application disconnects, replace its rows with the first group of a new subscription. To send another system only what it hasn't received, across restarts, use an [outbox](outbox.md).

Net changes can cancel out: a row inserted and removed between two groups does not appear. When every event matters, append each event as its own row with an explicit identity and query those rows. See [Changing results](../changes.md).

## Errors

| Error         | Raised when                                                |
| ------------- | ---------------------------------------------------------- |
| `EngineError` | The engine can't finish what you asked. `reason` says why. |
| `SchemaError` | A result does not decode with the query's schema.          |

Check `error.reason._tag` to decide what to do about an `EngineError`:

| `reason._tag` | What happened | What to do |
| --- | --- | --- |
| `Invalid` | A row fails its inbox schema, a query reads an unknown input or a calculation overflows. `cause` holds the detail. | Fix the data or the query. |
| `Stopped` | The wait needs a call the engine can't run, for example because the handler threw. `functionId`, `logicalCallId` and `reason` identify it. | Fix the function, then [reopen the pipeline](engines.md#storage-and-recovery). |
| `Unavailable` | Storage failed or the engine ended. `cause` holds the detail. | Reopen the pipeline. Your insert may have committed, so use a [keyed inbox](inbox.md#identify-a-record) to send it again safely. |
