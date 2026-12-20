# Outbox

An **outbox** delivers a finished [query](query.md)'s changes to a destination you implement: a warehouse table, a queue, a notification service. Each delivery carries a batch of `Insert` and `Remove` changes and an ID that stays the same when the delivery is retried.

## Declare an outbox

Pass a query and give the destination as `to`:

```ts
const Metrics = Outbox.make("Metrics", {
  query: totals,
  to: ({ deliveryId, changes }) => Console.log("deliver", deliveryId, JSON.stringify(changes)),
});
```

An outbox delivers changes even without readers. To read the result with `snapshot` or `subscribe`, register a [view](view.md) of the same query.

`to` receives a batch and returns an Effect. Its requirements become requirements of `Metrics.Live`, as with a [Fn](fn.md). A failure becomes an `OutboxError` with the outbox name and delivery ID.

The batch has these fields:

| Field | Meaning |
| --- | --- |
| `deliveryId` | An opaque ID, the same on every retry of this delivery. |
| `changes` | `Insert` and `Remove` changes, one per row occurrence. A replacement is a removal and an insertion in the same batch. |

## Implement it separately

Leave out `to` to declare the outbox alone, then implement it where it runs:

```ts
const Audit = Outbox.make("Audit", { query: totals });
const AuditLive = Audit.toLayer((batch) => Effect.log(batch.changes));
```

List either in the pipeline's `outboxes`. [Worker](worker.md) shows how to host implementations in another process.

## When deliveries happen

Each committed change to a query creates a pending delivery in the same transaction. As inference completes, one input batch can produce multiple deliveries. The local engines deliver in commit order within each outbox. Other outboxes and inference continue independently.

When a destination fails, `receipt.await` fails with `EngineError` and the delivery stays pending. The engine retries with the same delivery ID and changes, first after one second and then doubling up to five minutes, for 10 attempts in total. Reopening the SQLite pipeline resumes pending deliveries and their attempt counts. Send the original batch ID again to get a fresh wait on the same receipt.

When the last attempt fails, the outbox becomes undeliverable. The engine logs an error and sends nothing more to it. Later deliveries stay pending behind the failed one, so their order holds. Every receipt that waits on that outbox fails with `EngineError` whose `cause` is an `Outbox.Undeliverable` naming the outbox, the delivery ID and the attempt count. Other outboxes and inference continue. The state survives a restart, and nothing can resume the outbox yet.

A destination can receive a delivery more than once, for example when its acknowledgement is lost. Deduplicate by `deliveryId`, or write it in the same transaction as the changes.

A delivery describes net changes. A row inserted and removed in the same commit never appears. When every event matters, deliver a query over the immutable event rows.
