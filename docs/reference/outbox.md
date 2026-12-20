# Outbox

Use an **outbox** when another system needs to act on a [query](query.md)'s results. For example, add a reply to a review queue when you detect a double booking and remove it when someone cancels the original tour. Each delivery carries a batch of `Insert` and `Remove` changes and an ID that stays the same across retries.

## Declare an outbox

Pass a query and give the destination as `to`. This example uses `totals` from [Getting started](../getting-started.md):

```ts
const Metrics = Outbox.make("Metrics", {
  query: totals,
  to: ({ deliveryId, changes }) => Console.log("deliver", deliveryId, JSON.stringify(changes)),
});
```

An outbox delivers changes even without readers. To read the result with `snapshot` or `subscribe`, register a [view](view.md) of the same query.

`to` receives a batch and returns an Effect. Its requirements become requirements of `Metrics.Live`, as with a [Fn](fn.md). A typed failure becomes an `Outbox.OutboxError` with `outbox`, `deliveryId` and `cause`. You can declare a wider `schema` with the same columns as the query, as for a [view](view.md#declare-the-published-schema). The handler still receives the query's row type.

The batch has these fields:

| Field | Meaning |
| --- | --- |
| `deliveryId` | An opaque ID, the same on every retry of this delivery. |
| `changes` | `Insert` and `Remove` changes, one per row occurrence. A replacement is a removal and an insertion in the same batch. |

For example, when the timeout count rises from one to two, the destination receives `Remove` for `{ reason: "timeout", failures: 1 }` and `Insert` for `{ reason: "timeout", failures: 2 }`. Read `change._tag` for the operation and `change.row` for the value. Apply the whole batch atomically.

## Implement it separately

Leave out `to` to declare the outbox alone, then implement it where it runs:

```ts
const Audit = Outbox.make("Audit", { query: totals });
const AuditLive = Audit.toLayer((batch) => Effect.log(batch.changes));
```

List either in the pipeline's `outboxes`. [Worker](worker.md) shows how to host implementations in another process.

## When deliveries happen

One input batch can produce several deliveries as function calls finish. Once the engine commits a delivery, a later removal cannot cancel it. If every event matters, deliver a query over [immutable event rows](../changes.md).

[LocalPipelineEngine](engines.md) creates a pending delivery in the same transaction as each nonempty net change batch. A row inserted and removed within one commit never appears. `LocalPipelineEngine` sends one delivery at a time per outbox, in commit order. A slow destination holds up later deliveries to that outbox. Other outboxes and function calls can proceed independently. There is no built-in delivery timeout. Bound the destination request inside `to` if it could hang.

## Handle a lost acknowledgement

Suppose a database commits a review item, then the connection drops before your handler receives the reply. The engine can't tell whether the write succeeded. Make it safe to deliver the same changes twice:

1. In the destination transaction, claim `deliveryId` using a unique constraint. If it's new, apply the changes and commit both together.
2. If the handler reports a failure, the outbox retries with the same `deliveryId`. If the first transaction rolled back, the retry can claim the ID and apply the changes.
3. If the first transaction committed, acknowledge the duplicate without applying the changes again.

Two distinct deliveries can change the same review item. Deduplicating on the item's ID would discard the later removal. For a keyed mirror, also guard against stale writes from an expired [worker assignment](worker.md#when-a-slot-loses-contact).

## Failed deliveries

On a failed attempt, `receipt.await` can fail with `EngineError` while the delivery is still pending. `LocalPipelineEngine` retries automatically with the same ID and changes. Its fixed budget is **10 attempts including the first**, independent of `Fn.retry`. Delays start at one second and double with a five-minute cap. SQLite saves the count before each attempt. Reopening resumes pending deliveries without new input; it does not preserve a running backoff timer.

Resend the original inbox batch ID to get a fresh wait. Repeating the failed wait itself returns the same error. To distinguish a stopped outbox from a single failed attempt, inspect `EngineError.cause`:

```ts
const stoppedOutbox = (error: { cause: unknown }) =>
  Schema.is(Outbox.Undeliverable)(error.cause) ? error.cause : undefined;
```

When the budget runs out, the engine logs an error and stops sending to that outbox. Later deliveries stay pending behind the failed one. Fresh waits covering the blocked input or any later input fail with `Outbox.Undeliverable` as the cause. Its `outbox`, `deliveryId` and `attempts` identify the blocking delivery. Reopening SQLite preserves the stop. There is no API to list, skip or resume failed deliveries.
