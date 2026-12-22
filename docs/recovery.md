# Recover after a failure

When your application loses its connection to Tractorbeam, it may have no way to tell whether the last batch of data was accepted. Sending it again could count the same records twice. Skipping it could leave records out of your results.

The same uncertainty arises when a worker calls a model or writes to an external system. The operation might have succeeded even though the worker never received a response.

Tractorbeam records the progress of these operations separately. This lets you recover an interrupted pipeline without starting the entire computation over.

The examples below use SQLite so you can reopen the pipeline after a restart. Start with the operation you lost contact with and check [what the engine recorded](concepts/execution-and-recovery.md).

## When the sender loses the reply

Suppose you're importing a page of traces. Give the page a batch ID you can recover after a restart. If you lose the reply, evaluate the same insert with that ID. If Tractorbeam never received the page, it can accept it now. If it already accepted the page, you wait for the original batch without appending a second copy.

Within the same pipeline and inbox, the first accepted batch wins. A new ID for the same page could count its traces twice. Conversely, changing the data under an existing ID won't correct a mistake. To do that, [send a new revision](changes.md) in a new batch.

Try the [dashboard](../examples/failures/src/Failures.ts) with a fresh SQLite file after `pnpm install`:

```sh
pnpm --filter @tractorbeam/example-failures dev recovery.db
pnpm --filter @tractorbeam/example-failures dev recovery.db
```

The first run sends `page-1` twice. The second run sends both pages again after a restart. Compare the totals: both runs count three failures. Only the first prints `classify` and `deliver`. SQLite kept the results and the record of successful deliveries, so neither the classifier nor the destination had to do that work again.

Both runs finished. What if the worker stopped before it could report an answer?

## When a worker stops mid-call

Reopen the same named pipeline with the same SQLite file and one writer. The engine resumes pending work without a new insert. To find out whether the classifier will run again, look up the missing message in [function history](reference/fn.md#inspect-missing-results). What matters is whether the engine recorded the outcome.

| Last recorded state | What happens next |
| --- | --- |
| The engine saved the classifier's answer | The same input can reuse it. |
| The worker started but never reported | The attempt counts. If budget remains, the engine waits the full backoff and retries. Otherwise the call is `Indeterminate`. |
| The handler threw or returned the wrong number of results | The call is `Stopped`. Fix the handler and reopen the pipeline. The attempt counts, so it runs again only if budget remains. |
| A parent waited for a child | The parent can [replay within the same attempt](functions.md#replay-and-retry) with recorded child answers. |
| A declared failure exhausted its attempts | The failure stays recorded. Asking the same question again doesn't reset the budget. |

By default a function gets one attempt. If the worker lost contact during that attempt, you may see `Indeterminate` as soon as you reopen the pipeline. That means Tractorbeam doesn't know the outcome. The provider might have finished or charged you, so check its records before repeating an external action.

## When a delivery goes unacknowledged

Suppose a review queue accepts an item, but the worker never receives confirmation. The outbox retries with the same `deliveryId`. Your destination can use that ID to recognize a delivery it has already applied.

Store the ID and apply the changes in one destination transaction. If you save the ID first and crash before adding the item, you could skip it on retry. If you add the item first and crash before saving the ID, you could add it twice. With both writes in one transaction, you can safely acknowledge a previously recorded ID without applying its changes again.

By default, `evaluate` waits through automatic delivery retries. If you inserted with `wait: false`, run `yield* evaluation` to wait for the same work. To see why the queue is behind, [inspect the delivery and its attempts](reference/outbox.md#inspect-deliveries). `Retrying` means another attempt is due. `Stopped` means it won't run until you reopen the pipeline. `Failed` and `Indeterminate` mean the delivery exhausted its attempts and blocked later deliveries to that outbox, even across restarts.

Once a delivery exhausts its attempts, waits covering it fail with `Outbox.Undeliverable` as the cause. If it is `Indeterminate`, use its `deliveryId` to check whether the destination actually applied the write. There is no API to skip or resume [the blocking delivery](reference/outbox.md#failed-deliveries).

## Exercise an interruption

Before connecting a real destination, try losing a reply in a test. Have your destination record the delivery ID and apply the change, then report a failure on that first attempt. Let the next attempt succeed.

The original insert should finish successfully. Check both sides: your handler should see the same delivery ID twice, and the destination should show the change only once. If you see two writes, check that the destination saves the ID and the change together. See [Outbox](reference/outbox.md#handle-a-lost-acknowledgement) for the transaction pattern.

## Check your deployment

These restart guarantees require [persistent storage](reference/engines.md#storage-and-recovery). The in-memory engine and remote example host lose state when the host exits. For [remote workers](reference/worker.md#when-a-worker-disconnects), your application also owns authentication and restarting a worker that stops after a disconnect.
