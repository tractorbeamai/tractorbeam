# Outbox

If you keep a copy of a [query](query.md) result in another system, how do you keep the two in sync? For example, a [search index](../search.md) needs to remove entries that no longer match as well as add new ones.

An **outbox** delivers the changes to your code. Tractorbeam works out which rows to `Insert` and `Remove`, groups them into a delivery and assigns an ID that stays the same across retries. You supply the handler that applies those changes at the destination.

Your destination can receive the same delivery more than once. [Record the delivery ID with the write](#handle-a-lost-acknowledgement) so a lost reply doesn't repeat the write. If the application only needs to read the current rows, use a [view](view.md) instead.

## Declare an outbox

Pass a query and give the destination as `to`. This example uses `totals` from [Getting started](../getting-started.md):

```ts
const Metrics = Outbox.make("Metrics", {
  query: totals,
  to: ({ deliveryId, changes }) => Console.log("deliver", deliveryId, changes),
});
```

An outbox delivers changes even without readers. To read the result with `snapshot` or `subscribe`, register a [view](view.md) of the same query.

Here `to` logs each batch so you can see what your destination would receive:

| Field | Meaning |
| --- | --- |
| `deliveryId` | An opaque ID, the same on every retry of this delivery. |
| `changes` | `Insert` and `Remove` changes, one per row occurrence. A replacement is a removal and an insertion in the same batch. |

For example, when the timeout count rises from one to two, the destination receives `Remove` for `{ reason: "timeout", failures: 1 }` and `Insert` for `{ reason: "timeout", failures: 2 }`. Read `change._tag` for the operation and `change.row` for the value. Apply the whole batch atomically.

When you replace the log with a write, return an Effect from `to`. Supply the services it needs, such as a database client, to `Metrics.Live` as you would for a [Fn](fn.md). A typed failure becomes an `Outbox.OutboxError` with `outbox`, `deliveryId` and `cause`.

You can declare a wider `schema` with the same columns as the query, as for a [view](view.md#declare-the-published-schema). The handler still receives the query's row type.

## Implement it separately

Leave out `to` to declare the outbox alone, then implement it where it runs:

```ts
const Audit = Outbox.make("Audit", { query: totals });
const AuditLive = Audit.toLayer((batch) => Effect.log(batch.changes));
```

List either in the pipeline's `outboxes`. [Worker](worker.md) shows how to host implementations in another process.

## When deliveries happen

One input batch can produce several deliveries. For example, two classifiers might finish at different times, each changing the totals. The engine records a pending delivery in the same transaction as each commit that changes the query result.

Unlike a [subscription](pipeline.md#subscribe), an outbox keeps separate commits separate. If a row appears in one commit and disappears in the next, you'll receive both changes. If the row comes and goes within one commit, you'll see neither. If every event matters, deliver a query over [immutable event rows](../changes.md).

Each outbox delivers in commit order, one delivery at a time. A slow destination holds up later deliveries to that outbox. Other outboxes and function calls can proceed independently. There is no built-in delivery timeout. Bound the destination request inside `to` if it could hang.

## Handle a lost acknowledgement

Suppose a database commits a review item, then the connection drops before your handler receives the reply. The engine can't tell whether the write succeeded. Make it safe to deliver the same changes twice:

1. In the destination transaction, claim `deliveryId` using a unique constraint. If it's new, apply the changes and commit both together.
2. If the handler reports a failure, the outbox retries with the same `deliveryId`. If the first transaction rolled back, the retry can claim the ID and apply the changes.
3. If the first transaction committed, acknowledge the duplicate without applying the changes again.

Two distinct deliveries can change the same review item. Deduplicating on the item's ID would discard the later removal. If a [disconnected worker](worker.md#when-a-worker-disconnects) finishes a write late, an older update could overwrite a newer one. When your destination tracks revisions, reject older revisions there too.

## Failed deliveries

A failed `receipt.await` doesn't necessarily mean the outbox has stopped. A single failed delivery attempt can fail the wait with `EngineError` while the engine continues trying to deliver the same changes with the same ID.

- **To wait again**, resend the original inbox batch with the same batch ID. Repeating the failed wait itself returns the same error.
- **To estimate how long retries can take**, allow for **10 attempts including the first**, independent of `Fn.retry`. Delays start at one second and double with a five-minute cap. The delays don't include time spent in your handler.
- **After a restart**, SQLite resumes pending deliveries without new input. It saves the count before each attempt but doesn't preserve a running backoff timer.

To distinguish a stopped outbox from a single failed attempt, inspect `EngineError.cause`:

```ts
const stoppedOutbox = (error: { cause: unknown }) =>
  Schema.is(Outbox.Undeliverable)(error.cause) ? error.cause : undefined;
```

When the budget runs out, the engine logs an error and stops sending to that outbox. Later deliveries stay pending behind the failed one. Fresh waits covering the blocked input or any later input fail with `Outbox.Undeliverable` as the cause. Its `outbox`, `deliveryId` and `attempts` identify the blocking delivery. Reopening SQLite preserves the stop. There is no API to list, skip or resume failed deliveries.
