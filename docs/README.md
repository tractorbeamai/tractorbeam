# Tractorbeam

Tractorbeam is an efficient runtime for continuous computation over unstructured data.

Use language models, embedding models and your own TypeScript code to turn conversations, documents and agent traces into data your application can use. As new records arrive, Tractorbeam keeps results current and reuses answers you've already paid for.

## See what changes after a conversation ends

Your leasing assistant tells a customer, “I've moved your tour to 4 pm.” Did it cancel the 3 pm booking? Read the conversation once with a model, then check the booking records as they change.

Run the [tour audit](../examples/tour-audit/TourDemo.ts) from the repository root with Node.js 26.15.1 and pnpm 12.28.0. It uses a simulated model and needs no API key.

```sh
pnpm install
node examples/tour-audit/TourDemo.ts
```

Watch the reply enter the review queue when both bookings are active and leave when the original is canceled. Four booking updates, **one model call**.

## Where to start

Read [What is Tractorbeam?](what-is-tractorbeam.md) to see how the audit works. Or [build a failure dashboard](getting-started.md) in TypeScript and keep its results in SQLite.

| Question | Example |
| --- | --- |
| Can I afford to analyze every session? | [Mine 20 agent traces](trace-mining.md) and account for every model input, including retries. |
| Can a late event undo a correction? | [Follow booking changes](changes.md) from a snapshot to a live count. |
| What runs again after a failure? | [Extract text from scanned pages](functions.md) and trace a retry through two documents. |
| What if a write succeeds but the reply gets lost? | [Handle a repeated delivery](reference/outbox.md#handle-a-lost-acknowledgement) without applying it twice. |
| Would my tests catch twice as many model calls? | [Check the work behind a count](testing.md) even when the result looks right. |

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

## What works today

The SDK packages are private to this repository. Run examples from a checkout. The [programming model](../ENGINE.md#what-every-engine-owes-a-pipeline) explains why two traces can share an answer and still count twice. [LocalPipelineEngine](reference/engines.md) scans the full history to compute that count, even when it reuses the answer. Choose memory or a SQLite file for storage. The table describes this checkout; [Tractorbeam Database](../DATABASE.md) is a production design target.

| Capability | Status |
| --- | --- |
| Declaring inboxes, functions, views, outboxes and named pipelines | Works |
| Queries: filters, projections, joins, groups, aggregates, `latestBy`, running windows | Works with memory or SQL storage |
| Batch deduplication by ID and shared function calls by key | Works with memory or SQL storage |
| `send`, `query`, `snapshot` and `subscribe` | Work with memory or SQL storage |
| [Outbox delivery](reference/outbox.md) | Retries with a stable ID. After 10 unsuccessful attempts that outbox stops. |
| Reopening a named pipeline from a SQLite file | Works, with one writer per pipeline |
| Workers over Effect RPC, outbound (`Worker.run`) or push (`WorkerHttp.toWebHandler`) | Works over loopback HTTP, without authentication |
| Shared admission queue with resource policies (`Assignments.makeMemory`) | Experimental. State lives in process memory |
| `Fn` `timeout` and `retry` | `LocalPipelineEngine` enforces them in process. The assignment queue limits the grant lifetime and retries within the attempt budget. [An expired grant cannot stop remote code.](reference/worker.md#current-limits) |
| `batch.maxWait` | Declared only. Engines flush finite waves immediately. |
| Webhook inboxes | Read a stream you supply. Receiving HTTP requests and verifying signatures are not available |
