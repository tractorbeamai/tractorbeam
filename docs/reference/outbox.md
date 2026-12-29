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

When you replace the log with a write, return an Effect from `to`. Supply the services it needs, such as a database client, to `Metrics.Live` as you would for a [Fn](fn.md). The engine records a typed failure as a string in the delivery's [`status.error`](#inspect-deliveries).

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

## Change the query

The engine works out each delivery by comparing the query's current rows with everything the outbox has delivered. If you change a filter and [reopen the pipeline with its history](engines.md#storage-and-recovery), the next delivery removes the rows that no longer match and inserts the new ones.

If you add, remove or retype a column, the old rows no longer have the shape your handler expects. The next delivery inserts every current row in the new shape, without removing the old ones. Clear the destination first, or give the outbox a new name and a new destination.

## Handle a lost acknowledgement

Suppose a database commits a review item, then the connection drops before your handler receives the reply. The engine can't tell whether the write succeeded. Make it safe to deliver the same changes twice:

1. In the destination transaction, claim `deliveryId` using a unique constraint. If it's new, apply the changes and commit both together.
2. If the handler reports a failure, the outbox retries with the same `deliveryId`. If the first transaction rolled back, the retry can claim the ID and apply the changes.
3. If the first transaction committed, acknowledge the duplicate without applying the changes again.

Two distinct deliveries can change the same review item. Deduplicating on the item's ID would discard the later removal. If a [disconnected worker](worker.md#when-a-worker-disconnects) finishes a write late, an older update could overwrite a newer one. When your destination tracks revisions, reject older revisions there too.

## Configure retries

If the destination is temporarily unavailable, Tractorbeam retries the write. The insert doesn't wait for it, and you don't need to send the input again. By default, each delivery gets **10 attempts including the first**. The delay before the first retry is one second. Each subsequent delay doubles up to five minutes. Time spent in the handler is separate from these delays.

To give a destination two retries, after two and four seconds respectively, set `retry` on the outbox:

```ts
const Audit = Outbox.make("Audit", {
  query: totals,
  retry: { maxAttempts: 3, initialDelay: "2 seconds" },
});
```

A custom policy replaces the default. It takes the same options as [function retries](fn.md#declaration-options), with a separate budget for each delivery:

| Option | Meaning when you supply `retry` |
| --- | --- |
| `maxAttempts` | Required positive safe integer. Set it to `1` to disable retries. |
| `initialDelay` | Delay before the first retry. Defaults to **zero**, so `{ maxAttempts: 3 }` retries immediately. |
| `multiplier` | Positive finite factor applied to each successive delay. Defaults to `2`. |
| `maxDelay` | Upper bound on each delay. Defaults to no cap. |

Both delays accept Effect `Duration.Input` values. When you [reopen a pipeline with its history](engines.md#storage-and-recovery), the engine preserves the recorded attempt count and resumes pending deliveries with attempts left.

## Inspect deliveries

If the [dashboard](../../examples/failures/src/Failures.ts) is behind, check whether the latest totals are waiting for an earlier write. Start with one row per delivery:

```ts
const deliveries = Query.from(Metrics.deliveries).select((d) => d);
```

Inside `program`, run `yield* analytics.evaluate(deliveries)` after inserting a batch. Each row contains `deliveryId`, `changes`, `attempt` and `status`. Read `status._tag` to decide what to do:

| Tag | What it means |
| --- | --- |
| `Queued` | The delivery is waiting its turn. Check for an earlier delivery to this outbox. |
| `Running` | A write is in progress. |
| `Retrying` | The last attempt failed. `status.error` describes the failure as a string. Tractorbeam will retry automatically. |
| `Stopped` | Tractorbeam can't run the write, for example because the handler threw. `status.reason` says why. Fix the cause and [reopen the pipeline](engines.md#storage-and-recovery) to resume. |
| `Succeeded` | Tractorbeam recorded the acknowledgement. |
| `Failed` | The delivery exhausted its attempts and the last one reported a failure. `status.error` describes it as a string. |
| `Indeterminate` | The delivery exhausted its attempts and the last one never reported back. The destination may have applied it. |

To see individual attempts, including failures before a success, query `Metrics.physicalCalls`:

```ts
const attempts = Query.from(Metrics.physicalCalls)
  .unnest((p) => ({ member: p.members }))
  .select((p) => ({
    deliveryId: p.member.logicalCallId,
    physicalCallId: p.physicalCallId,
    attempt: p.member.attempt,
    result: p.member.result,
  }));
```

The rows follow the [function history format](fn.md#see-what-happened-to-each-input). Each retry has a new `physicalCallId` and the same `logicalCallId`, equal to `deliveryId`. A reported failure carries a string error. If the second attempt succeeds, you'll see two physical calls but only one delivery, with `attempt: 2` and status `Succeeded`.

## Wait for the destination

An insert finishes once its changes are in the outbox, so the destination may still be a moment behind. That's usually what you want: a slow search index shouldn't slow down the code that sends you documents.

Sometimes your next step reads from the destination. A test might check what was written, or a script might exit as soon as it's done. In those cases, check the deliveries until they've all succeeded:

```ts
const written = Effect.gen(function* () {
  const analytics = yield* Analytics;

  yield* analytics
    .evaluate(Query.from(Metrics.deliveries).select((d) => ({ tag: d.status._tag })))
    .pipe(
      Effect.repeat({
        schedule: Schedule.spaced("100 millis"),
        until: (rows) => rows.every(({ tag }) => tag === "Succeeded"),
      }),
    );
});
```

This covers every delivery to the outbox, including ones caused by later inserts. It doesn't end if a delivery [fails for good](#failed-deliveries), so add a timeout if that could happen.

## Failed deliveries

When a delivery exhausts its attempts, its status becomes `Failed` or `Indeterminate`. The insert that caused it has already finished, so nothing in your sending code reports the failure. Query the deliveries to find it:

```ts
const failed = Query.from(Metrics.deliveries)
  .where((d) => or(eq(d.status._tag, "Failed"), eq(d.status._tag, "Indeterminate")))
  .select((d) => ({ deliveryId: d.deliveryId, attempts: d.attempt }));
```

If the status is `Indeterminate`, check the destination's records: the write may have succeeded even though every acknowledgement was lost.

Later deliveries to that outbox stay queued behind a `Failed` or `Indeterminate` one, even after you reopen the pipeline with its history. Other outboxes can continue. There is no API to skip or resume a failed delivery.
