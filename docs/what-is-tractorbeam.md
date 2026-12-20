# What is Tractorbeam?

Tractorbeam is an efficient runtime for continuous computation over unstructured data.

You can use it to find recurring failures in agent traces, extract information from scanned documents or check what a support agent promised against what happened in your application. You write the computation in TypeScript. Tractorbeam runs it as data arrives, records the answers and shares them wherever the same work is needed.

## Why keep a computation running?

Suppose a leasing assistant tells a customer, “I've moved your tour to 4 pm.” You want a person to review that reply if the customer still has **two active bookings**.

A language model can tell you what the assistant promised. Only the booking system can tell you whether it kept that promise. The conversation ends before you have both booking records. And an hour later, someone might fix the mistake.

Run the check once and you can miss the double booking. Run the whole check on every booking update and you keep paying the model to read the same conversation.

With **continuous computation**, you describe which replies belong in the review queue. As you send in conversations and booking updates, Tractorbeam adds replies that match and removes those that stop matching.

```text
Conversation ──► Read the promise once ──┐
                                         ├──► Are both tours booked? ──► Review queue
Booking updates ──► Latest status by ID ─┘
```

## Give the model just the conversation

The [tour audit](../examples/tour-audit/TourAudit.ts) gets both booking IDs from the application. It asks the model one question: did the assistant claim to have moved an existing appointment?

```ts
const claims = Query.from(Turns)
  .where((t) => eq(eq(t.originalId, t.replacementId), false))
  .extend((t) => ({ claim: ReadPromise.call(t.conversation) }))
  .select((t) => ({ traceId: t.traceId, turn: t.turn, promise: t.claim.promise }));
```

`Turns` is an **inbox** of conversation records. The filter rules out pairs with identical IDs before spending anything on inference. `ReadPromise` is a [function](reference/fn.md) whose implementation calls the model. Its input contains the customer's request, the booking tool's response and the assistant's reply.

For the example conversation, the result is `{ traceId: "tour-17", turn: 6, promise: "moved" }`. Neither booking's current status goes into the model call. When a status changes, the function still has the same input and can reuse its recorded answer.

## Keep the review queue current

The audit keeps the promises to move a tour in a **view**, a query result the runtime maintains even when nobody is reading it. It keeps the original quote and both booking IDs so reviewers can see the evidence.

For each promise, check whether both IDs appear among the currently booked tours:

```ts
const duplicates = Query.from(Promises)
  .semiJoin(booked, (p, t) => eq(p.originalId, t.id))
  .semiJoin(booked, (p, t) => eq(p.replacementId, t.id))
  .select((p) => p);
```

Each `semiJoin` keeps a promise if it finds a matching booking. An [outbox](reference/outbox.md) sends changes to the review queue. When both tours are booked, the reviewer sees the exact quote and its location in the conversation. Cancel the original tour and the item disappears. The conversation stays on record.

## Can you trust an empty queue?

An empty queue alone can't tell you whether the customer has just one booking. Check two other places:

- If the model found a promise but either booking record is missing, the audit's `AwaitingEvidence` query returns the trace and turn. [Follow the booking updates](changes.md) to see how late records affect the result.
- If the model hasn't answered, inspect `ReadPromise.logicalCalls`. A call can still be running or have failed after retries. [Trace mining](trace-mining.md#account-for-the-missing-trace) shows how to count missing answers alongside successes.

## What makes it efficient?

At ten conversations per second, one extra model input per conversation adds **864,000 inputs a day**. The choice of what to send to a model matters as much as how often the data changes.

Filter before inference. Give a function only the inputs that determine its answer. Reuse that function across reports. A second report asking for the same promise can share the answer. Asking whether the customer sounded frustrated is a different question and needs its own work.

The local engines still scan the input history to evaluate queries. The saving in this example is specific: the [offline demo](README.md#see-what-changes-after-a-conversation-ends) processes four booking updates without another model call.

## Start in one process

A **pipeline** groups your inputs, functions and results. An [engine](reference/engines.md) stores their state and decides which calls are needed. A [worker](reference/worker.md) runs your code. You can run both in the same Node.js process.

[Build a failure dashboard](getting-started.md) to see how an existing classifier fits into a pipeline and what survives a restart.
