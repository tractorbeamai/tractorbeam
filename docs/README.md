# Tractorbeam SDK

The Tractorbeam SDK declares a data pipeline as a set of relations in TypeScript with [Effect](https://effect.website). Inboxes accept facts. Queries derive rows from them and call your code through functions. Views name the results, and outboxes deliver their changes to other systems. An engine runs the pipeline. It decides when to call your functions, records the outcomes and publishes the results.

```ts
const totals = Query.from(Failures)
  .groupBy((f) => ({ reason: Classify.call(f.message) }))
  .aggregate(() => ({ failures: count() }));
```

The SDK checks that every function and outbox has an implementation and tracks the Effect services those implementations need.

## How the parts fit

- A **[Pipeline](reference/pipeline.md)** is a named Effect service. You `yield*` it to append facts and read results.
- An **[Inbox](reference/inbox.md)** is an append-only relation of immutable facts. Webhook inboxes read deliveries from a Connection.
- A **[Fn](reference/fn.md)** maps a value to a value. A query calls it with `.call`, and the engine shares one call among all rows with the same key.
- A **[Query](reference/query.md)** describes a relation: filters, projections, joins, groups, aggregates and windows.
- A **[View](reference/view.md)** gives a query a name, so other queries can read it and you can snapshot it.
- An **[Outbox](reference/outbox.md)** delivers a query's changes to a destination you implement.
- A **[Worker](reference/worker.md)** hosts function and outbox implementations, in process or in another process over HTTP.
- An **[Engine](reference/engines.md)** registers the pipeline and runs it: in memory, on SQLite, or through a shared work queue.

## What works today

The packages are private to this repository and unpublished. The table lists what each part does today, and its limits.

| Capability | Status |
| --- | --- |
| Declaring inboxes, functions, views, outboxes and named pipelines | Works |
| Queries: filters, projections, joins, groups, aggregates, `latestBy`, running windows | Works in both local engines |
| Batch deduplication by ID, shared function calls by key, `memo` and `recomputable` | Works in both local engines |
| `append`, `collect`, `snapshot` and `subscribe` | Works in both local engines |
| Outbox delivery with a stable delivery ID across retries | Works. Delivery happens during `append`, and a failed delivery is retried on the next `append` |
| Reopening a named pipeline from a SQLite file | Works, with one writer per pipeline |
| Workers over Effect RPC, outbound (`Worker.run`) or push (`WorkerHttp.toWebHandler`) | Works over loopback HTTP, without authentication |
| Shared admission queue with resource policies (`Assignments.makeMemory`) | Experimental. State lives in process memory |
| `Fn` `timeout` and `retry`, `batch.maxWait` | Declared only. Current engines ignore them and treat every typed failure as terminal |
| Webhook inboxes | Read a stream you supply. Receiving HTTP requests and verifying signatures are not available |

## Where to start

Follow [Getting started](getting-started.md) to build a pipeline that classifies failures and counts them, then keep its state in SQLite.
