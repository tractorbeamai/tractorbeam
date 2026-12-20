# Tractorbeam SDK

Tractorbeam keeps query results up to date as data arrives. Write a pipeline in TypeScript with [Effect](https://effect.website) and call your own code inside a query. For example, ask a model to classify failure messages and count the traces in each category:

```ts
const totals = Query.from(Failures)
  .groupBy((f) => ({ reason: Classify.call(f.message) }))
  .aggregate(() => ({ failures: count() }));
```

If a hundred traces have the same message, they share one classification. All hundred count.

## Where to start

- [What is Tractorbeam?](what-is-tractorbeam.md) Follow three traces through two calls and one dashboard update.
- [Getting started](getting-started.md) Build the classifier, run it offline and reopen it from SQLite.
- [Mine agent traces](trace-mining.md) Filter before inference and find the trace that failed after three attempts.
- [Follow changing results](changes.md) Check an agent's claim against live bookings and watch a review item disappear.
- [Run functions](functions.md) See what runs again when a handler waits for a child call.
- [Test a pipeline](testing.md) Check the rows and the work it took to produce them.

## API reference

| I want to… | Start with |
| --- | --- |
| Append facts or read webhook deliveries | [Inbox and Connection](reference/inbox.md) |
| Filter, join, group or window rows | [Query](reference/query.md) |
| Call TypeScript from a query and inspect outcomes | [Fn](reference/fn.md) |
| Declare prompts and embeddings | [Ai](reference/ai.md) |
| Keep a result up to date | [View](reference/view.md) |
| Deliver changes to another system | [Outbox](reference/outbox.md) |
| Register declarations, send batches and read results | [Pipeline](reference/pipeline.md) |
| Choose storage or schedule work | [Engines](reference/engines.md) |
| Run handlers locally or over HTTP | [Worker](reference/worker.md) |

## Run an example

Run `pnpm install` at the repository root, then choose a demo. All three run offline without API keys.

| Command | What to watch for |
| --- | --- |
| `node examples/trace-mining/TraceDemo.ts` | Fourteen findings share one embedding. |
| `node examples/tour-audit/TourDemo.ts` | Four booking updates cost no further inference. |
| `node examples/analytics/Demo.ts` | A webhook stream feeds a pipeline. Pass a SQLite filename to keep the results. |

## What works today

The packages are private to this repository and unpublished. The table lists what each part does today, and its limits.

| Capability | Status |
| --- | --- |
| Declaring inboxes, functions, views, outboxes and named pipelines | Works |
| Queries: filters, projections, joins, groups, aggregates, `latestBy`, running windows | Works in both local engines |
| Batch deduplication by ID and shared function calls by key | Works in both local engines |
| `send`, `query`, `snapshot` and `subscribe` | Work in both local engines |
| [Outbox delivery](reference/outbox.md) | Retries with a stable ID. After 10 unsuccessful attempts that outbox stops. |
| Reopening a named pipeline from a SQLite file | Works, with one writer per pipeline |
| Workers over Effect RPC, outbound (`Worker.run`) or push (`WorkerHttp.toWebHandler`) | Works over loopback HTTP, without authentication |
| Shared admission queue with resource policies (`Assignments.makeMemory`) | Experimental. State lives in process memory |
| `Fn` `timeout` and `retry` | Local engines enforce them in process. The assignment queue limits the grant lifetime and retries within the attempt budget. [An expired grant cannot stop remote code.](reference/worker.md#current-limits) |
| `batch.maxWait` | Declared only. Engines flush finite waves immediately. |
| Webhook inboxes | Read a stream you supply. Receiving HTTP requests and verifying signatures are not available |
