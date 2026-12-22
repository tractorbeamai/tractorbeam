# What is Tractorbeam?

Tractorbeam is an efficient runtime for continuous computation over unstructured data.

Use Tractorbeam to process documents, conversations, agent traces and other data with language models, embedding models and your own TypeScript code. As new data arrives, Tractorbeam keeps your results up to date and reuses work it has already done.

For example, you can use Tractorbeam to:

- Find recurring failures across millions of agent conversations.
- Extract structured information from documents as they arrive.
- Keep a search index up to date as its source data changes.
- Check what an AI agent promised against what actually happened in your application.
- Continuously evaluate the quality of production AI systems.

## Why Tractorbeam?

Processing unstructured data can be expensive. A single transformation might involve a language model, a GPU, an external API or several minutes of computation.

At ten conversations per second, one additional model call per conversation adds 864,000 model calls per day.

How you organize that computation matters. Filtering irrelevant conversations before inference saves money. Sharing an answer between several consumers saves money. Reusing a previous result when related data changes saves money.

Tractorbeam lets you describe the results you want and the functions needed to produce them. The runtime manages execution, records outcomes and shares work across your pipeline.

## See what changes after a conversation ends

Suppose a leasing assistant tells a customer, “I've moved your tour to 4 pm.” You want a person to review that reply if the customer still has **two active bookings**.

A language model can tell you what the assistant promised. Only the booking system can tell you whether it kept that promise. The conversation ends before you have both booking records. And an hour later, someone might fix the mistake.

Run the check once and you can miss the double booking. Run the whole check on every booking update and you keep paying the model to read the same conversation.

With **continuous computation**, you describe which replies belong in the review queue. As you send in conversations and booking updates, Tractorbeam adds replies that match and removes those that stop matching.

```text
Conversation ──► Read the promise once ──┐
                                         ├──► Are both tours booked? ──► Review queue
Booking updates ──► Latest status by ID ─┘
```

Run the [tour audit](../examples/tour-audit/src/TourDemo.ts) from the repository root with Node.js 26.15.1 and pnpm 12.28.0. It uses a simulated model and needs no API key.

```sh
pnpm install
pnpm --filter @tractorbeam/example-tour-audit dev
```

Watch the reply enter the review queue when both bookings are active and leave when the original is canceled. Four booking updates, **one model call**.

### Give the model just the conversation

The [tour audit](../examples/tour-audit/src/TourAudit.ts) gets both booking IDs from the application. It asks the model one question: did the assistant claim to have moved an existing appointment?

```ts
const claims = Query.from(Turns)
  .where((t) => eq(eq(t.originalId, t.replacementId), false))
  .extend((t) => ({ claim: ReadPromise.call(t.conversation) }))
  .select((t) => ({ traceId: t.traceId, turn: t.turn, promise: t.claim.promise }));
```

`Turns` is an **inbox**. Your application sends it a record of each conversation turn, including the IDs of the original and replacement bookings. If those IDs are the same, there can't be two different bookings to review. The `where` filter lets us rule out those cases without paying for a model call.

For the remaining turns, `ReadPromise` asks the model to interpret the conversation. It can see the customer's request, the booking tool's response and the assistant's reply. The query keeps the model's answer alongside the information you need to find the reply again. For this conversation, it returns `{ traceId: "tour-17", turn: 6, promise: "moved" }`.

Notice what we left out of `ReadPromise`: the current status of each booking. A cancellation tomorrow changes whether someone needs to review the reply. It doesn't change what the assistant promised today. Because the input to the [function](reference/fn.md) stays the same, Tractorbeam can reuse the answer.

### Keep the review queue current

The audit keeps the promises to move a tour in a **view**, a query result the runtime maintains even when nobody is reading it. It keeps the original quote and both booking IDs so reviewers can see the evidence.

We can now answer the other half of the question using the booking records alone. The `booked` query takes the latest revision of each booking and keeps the ones that are still active. For each promise, we check whether both IDs appear in that result:

```ts
const duplicates = Query.from(Promises)
  .semiJoin(booked, (p, t) => eq(p.originalId, t.id))
  .semiJoin(booked, (p, t) => eq(p.replacementId, t.id))
  .select((p) => p);
```

The first `semiJoin` keeps promises where the original booking is active. The second keeps only those where the replacement is also active. A reviewer needs the promise and its location in the conversation, so the query returns the promise itself.

An [outbox](reference/outbox.md) sends changes in this result to the review queue. When both bookings are active, the queue receives an item to add. When someone cancels the original booking, the queue receives the same item to remove. The conversation stays on record.

### Can you trust an empty queue?

An empty queue alone can't tell you whether the customer has just one booking. Check two other places:

- If the model found a promise but either booking record is missing, the audit's `AwaitingEvidence` query returns the trace and turn. [Follow the booking updates](changes.md) to see how late records affect the result.
- If the model hasn't answered, inspect `ReadPromise.logicalCalls`. A call can still be running or have failed after retries. [Trace mining](trace-mining.md#account-for-the-missing-trace) shows how to count missing answers alongside successes.

## Where to start

To work with real documents, compare [forecasts with reported results](../starters/predictions/README.md) or [find the pages behind a name](../starters/context/README.md). Both starters read public PDFs with your own Reducto and OpenAI keys and reuse the answers when you ask a second question.

You can also try this programming model in a single Node.js process, without setting up a database server or connecting a model provider. In [Getting started](getting-started.md), you'll build a pipeline that counts failures across agent sessions. You'll see which messages the classifier reads, then save its work in SQLite and run the program again.

The guides below run examples from this repository. Clone it, then run `pnpm install` from its root with Node.js 26.15.1 and pnpm 12.28.0.

## Concepts

Start with [continuous computation](concepts/continuous-computation.md) to see how a pipeline keeps a result current. Then explore the decisions behind it:

- [Queries and results](concepts/queries-and-results.md): What does each row represent?
- [Functions and shared work](concepts/functions-and-shared-work.md): When can two inputs use the same answer?
- [When queries run](concepts/when-queries-run.md): Which results should be ready before anyone asks?
- [Time and changing data](concepts/time-and-changing-data.md): Which version wins when events arrive late?
- [Replay and retry](concepts/replay-and-retry.md): Why can a function run twice even when nothing failed?
- [Execution and recovery](concepts/execution-and-recovery.md): What can you safely retry?
- [Engines and workers](concepts/engines-and-workers.md): Where should state and code live?

## Guides

| Question | Example |
| --- | --- |
| Can I use my existing model client? | [Connect a TypeScript classifier](models.md) and inspect a failed request. |
| Will a new prompt rerun yesterday's work? | [Compare model and prompt changes](models.md#decide-when-to-ask-again) before a backfill. |
| Can I afford to analyze every session? | [Mine 20 agent traces](trace-mining.md) and account for every model input, including retries. |
| Which features divide buyers across products? | [Compare product reviews](product-reviews.md) and trace each count back to the original reviews. |
| Can customers still find a deleted document? | [Keep a search index up to date](search.md) through edits, late arrivals and deletions. |
| Can a late event undo a correction? | [Follow booking changes](changes.md) from a snapshot to a live count. |
| What runs again after a failure? | [Extract text from scanned pages](functions.md) and trace a retry through two documents. |
| What survives a restart? | [Recover after a failure](recovery.md) without counting the same input twice. |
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
| Run a program from the terminal | [`tractorbeam run`](reference/engines.md#run-a-program) |
| Choose what to keep across restarts | [Engines](reference/engines.md) |
| Run handlers locally or over HTTP | [Worker](reference/worker.md) |

## What works today

Tractorbeam is in beta. Run the engine in one Node.js process or a [Cloudflare Durable Object](../examples/cloudflare-do/README.md) with SQLite. Releases can change the API and the format of stored data, so start each version with a fresh database. The local engine shares function results by key. Reusing a model answer saves inference, but processing time can still grow with the size of your input history.

| Capability | Status |
| --- | --- |
| Declaring inboxes, functions, views, outboxes and named pipelines | Works |
| Queries: filters, projections, joins, groups, aggregates, `latestBy`, running windows | Supported by both local storage options |
| [Inbox deduplication by record key](reference/inbox.md#identify-a-record) and shared function calls | Last as long as you keep the pipeline's history |
| `evaluate`, `snapshot` and `subscribe` | Supported by both local storage options |
| [Outbox delivery](reference/outbox.md) | Retries with a stable ID. Each delivery gets 10 attempts by default. Exhausting them stops that outbox. |
| [Reopening a named pipeline](reference/engines.md#storage-and-recovery) | Requires persistent storage and one local writer per store |
| [Shared resource limits](reference/engines.md#share-a-quota-across-functions) | Pipelines in one engine share capacity. Persistent storage retains quota history across restarts. |
| [Remote workers](reference/worker.md#current-limits) | Outbound and HTTP handlers are available. The example host runs in memory without authentication. |
| `Fn` `timeout` and `retry` | Supported locally and remotely. [A timeout can't undo an external request.](reference/worker.md#current-limits) |
| `batch.maxWait` | Required when declaring a batch, but workers can receive a partial batch immediately. The engine doesn't enforce the wait. |
| Webhook inboxes | Read a stream you supply. Receiving HTTP requests and verifying signatures are not available |
