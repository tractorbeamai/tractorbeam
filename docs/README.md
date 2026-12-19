# Tractorbeam SDK

The Tractorbeam SDK declares a data pipeline as a set of relations in TypeScript with [Effect](https://effect.website). Inboxes accept facts. Queries derive rows from them and call your code through functions. Views name the results, and outboxes deliver their changes to other systems. An engine runs the pipeline. It decides when to call your functions, records the outcomes and publishes the results.

```ts
const totals = Query.from(Failures)
  .groupBy((f) => ({ reason: Classify.call(f.message) }))
  .aggregate(() => ({ failures: count() }));
```

The SDK checks that every function and outbox has an implementation and tracks the Effect services those implementations need.

## Which failures keep showing up in agent traces?

Run `node examples/trace-mining/TraceDemo.ts` from the workspace root after `pnpm install`. The [offline demo](../examples/trace-mining/TraceDemo.ts) feeds the [trace mining pipeline](../examples/trace-mining/TraceMining.ts) 20 completed coding sessions, one every 100 ms. It uses synthetic Effect AI providers and needs no API key.

Four short traces skip inference. Three detectors inspect the other 16 transcripts. Eight trigger extraction. Trace 18 returns malformed model output three times. The coverage query shows seven successes and one failure, and the failure query returns its input and error. The seven successful traces yield 14 serious findings that share one label, so the search index needs just one embedding call.

The console stands in for both destinations. Replace the demo's `LanguageModel` and `EmbeddingModel` layers to use real providers. The [optimization notes](../OPTIMIZATION.md) explain where the work goes at 10 traces per second and what an engine could estimate before deployment.

## Did the agent actually move the tour?

Run `node examples/tour-audit/TourDemo.ts` from the workspace root after `pnpm install`. The [audit](../examples/tour-audit/TourAudit.ts) asks a model what the agent promised, then checks live booking records. The [offline demo](../examples/tour-audit/TourDemo.ts) supplies one synthetic conversation and a fixed Effect AI response. No API key is needed.

The agent says it moved a tour from 3 pm to 4 pm. The new booking alone leaves the claim unresolved. When both bookings appear active, the review queue gains the exact reply and its trace location. A cancellation removes the item. A stale booking event cannot reopen it. Only the conversation goes to the model, so the four booking updates cost no further inference.

The scenario comes from a [course trace and reviewer note](https://github.com/ai-evals-course/recipe-chatbot/blob/e08dec083c32e4e300dd87d9439661cf815039c4/lesson-4/nurtureboss_traces_labeled.json#L983-L1280). The course trace cannot establish the state of the original appointment. The demo adds a fictional booking feed to answer that question. It tracks current duplicates, not historical fault or all ways a reschedule can fail.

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
| `send`, `query`, `snapshot` and `subscribe` | Work in both local engines |
| Outbox delivery with a stable delivery ID across retries | Each outbox retries automatically while the engine runs |
| Reopening a named pipeline from a SQLite file | Works, with one writer per pipeline |
| Workers over Effect RPC, outbound (`Worker.run`) or push (`WorkerHttp.toWebHandler`) | Works over loopback HTTP, without authentication |
| Shared admission queue with resource policies (`Assignments.makeMemory`) | Experimental. State lives in process memory |
| `Fn` `timeout` and `retry` | Both local engines enforce them for in-process workers. The experimental assignment queue does not. |
| `batch.maxWait` | Declared only. Engines flush finite waves immediately. |
| Webhook inboxes | Read a stream you supply. Receiving HTTP requests and verifying signatures are not available |

## Where to start

Follow [Getting started](getting-started.md) to build a pipeline that classifies failures and counts them, then keep its state in SQLite.
