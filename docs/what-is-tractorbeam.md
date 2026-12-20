# What is Tractorbeam?

Tractorbeam lets you call your own code inside a query and keep the answer up to date as data arrives. You write the query in TypeScript. A function in that query can take minutes, cost money and fail. You can ask which inputs it processed and what happened to each one.

Suppose you're on call. You want to know **which failures keep showing up** across thousands of agent traces. You have the messages, but someone needs to read each one and assign a reason. You pay a model to do that.

## Ask for counts

Give the model one message at a time. Group the traces by the answer:

```ts
const totals = Query.from(Failures)
  .groupBy((f) => ({ reason: Classify.call(f.message) }))
  .aggregate(() => ({ failures: count() }));
```

`Failures` is an **inbox**. Each row records one failure. `Classify` is a **function** you implement. The query says which answers you need. You can build it, pass it to another function or use it in another query without spending anything on inference.

## Decide when to do the work

For a one-time report, run `yield* analytics.query(totals)`. For a dashboard, register a **view** in your pipeline:

```ts
const Totals = View.make("Totals", { query: totals });
```

The engine keeps `Totals` up to date even when the dashboard is closed. That's **materialization**. It can cost money while nobody is reading. If you just want to reuse the definition, keep `totals` as a TypeScript value.

## Follow three rows through two calls

Send a page containing traces `a` and `b`, then another containing `c`. By default, the whole input to `Classify` identifies the call. Two traces have the same message:

```text
Failures                         Classify                  Totals

a  Request timed out  ──┐
                        ├──────► "timeout"  ─────────────► timeout  2
c  Request timed out  ──┘

b  Permission denied  ─────────► "other"    ─────────────► other    1
```

The worker classifies `a`'s message once. When `c` arrives, the engine reuses that recorded answer. Both rows count. A **relation** can contain repeated rows, and their order has no meaning.

Sending the first page again with the same batch ID has a different effect: the inbox gains no rows. Use the same batch ID to retry a write and a new one for a new observation, even when its contents look familiar.

## See why a result is missing

What if the dashboard shows only one reason? A call might still be running, or it might have failed. Read the function's own records with an ordinary query inside your Effect program:

<!-- prettier-ignore -->
```ts
const calls = yield* analytics.query(
  Query.from(Classify.logicalCalls).select((c) => ({ message: c.input, status: c.status })),
);
```

Each row represents one requested answer. A **logical call** can take several attempts. A worker can also handle several inputs in one batch. Check [function execution](functions.md) before using a row count to estimate model requests.

## Send the changes elsewhere

An **outbox** delivers changes to a destination you choose. Point it at `totals`. When `c` arrives after the first page settles, the destination sees:

| Change | Reason  | Failures |
| ------ | ------- | -------: |
| Remove | timeout |        1 |
| Insert | timeout |        2 |

The original traces stay in the inbox. The previous count leaves the result. If your destination commits the update but its reply gets lost, it can recognize the [same delivery ID](reference/outbox.md) on retry.

## Run the pipeline

A **pipeline** names the inboxes, functions, views and outboxes that belong together. An [engine](reference/engines.md) stores their state. A [worker](reference/worker.md) runs your handlers. Both can live in the same Node.js process.

[Build this example](getting-started.md) with a stand-in for the model, then reopen it from SQLite. Or [mine agent traces](trace-mining.md) to see how much work you can skip by filtering before inference.
