# Outbox

An **outbox** delivers a finished [query](query.md)'s changes to a destination you implement: a warehouse table, a queue, a notification service. Each delivery carries a batch of `Insert` and `Remove` changes and an ID that stays the same when the delivery is retried.

## Declare an outbox

Choose how the outbox consumes the query with `.stream()` or `.materialize()`, and give the destination as `to`:

```ts
const Metrics = Outbox.make("Metrics", {
  query: totals.materialize(),
  to: ({ deliveryId, changes }) => Console.log("deliver", deliveryId, JSON.stringify(changes)),
});
```

| Mode                  | Delivers changes | Readable with `snapshot` and `subscribe` |
| --------------------- | ---------------- | ---------------------------------------- |
| `query.stream()`      | Yes              | No                                       |
| `query.materialize()` | Yes              | Yes                                      |

`to` receives a batch and returns an Effect. Its requirements become requirements of `Metrics.Live`, as with a [Fn](fn.md). A failure becomes an `OutboxError` with the outbox name and delivery ID.

The batch has these fields:

| Field | Meaning |
| --- | --- |
| `deliveryId` | An opaque ID, the same on every retry of this delivery. |
| `changes` | `Insert` and `Remove` changes, one per row occurrence. A replacement is a removal and an insertion in the same batch. |
| `mode` | `{ kind: "stream" }` or `{ kind: "materialize" }`. |

## Implement it separately

Leave out `to` to declare the outbox alone, then implement it where it runs:

```ts
const Audit = Outbox.make("Audit", { query: totals.stream() });
const AuditLive = Audit.implement((batch) => Effect.log(batch.changes));
```

List either in the pipeline's `outboxes`. [Worker](worker.md) shows how to host implementations in another process.

## When deliveries happen

In the current engines, `append` computes each outbox's changes and commits them as pending deliveries together with the batch. It then sends them, in order, before it returns. Appends that change nothing deliver nothing.

When a destination fails, `append` fails with `EngineError` and the delivery stays pending. The next `append` on the same pipeline, even of a duplicate batch, sends it again with the same delivery ID and changes before it accepts new rows. The SQLite engine keeps pending deliveries across restarts.

A destination can receive a delivery more than once, for example when its acknowledgement is lost. Deduplicate by `deliveryId`, or write it in the same transaction as the changes.

A delivery describes net changes. A row inserted and removed by the same append never appears. When every event matters, deliver a query over the immutable event rows.
