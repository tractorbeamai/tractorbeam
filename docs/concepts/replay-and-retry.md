# Replay and retry

A function can run more than once even when nothing has failed. To understand why, consider a document reader that needs to recognize text on a scanned page before it can decide what to do next.

If the page contains an invoice, the reader should extract line items. Otherwise it should return the text. You can make that decision with an ordinary TypeScript `if` statement. But the worker can't take either branch until it has the text.

## How a function waits for another function

The document reader is the **parent**. The function it calls to recognize the text is a **child**. If the answer isn't available yet, the parent can pause while the child runs. This is called **suspension**.

> 1. **The reader requests the text.** It can't decide what to do with the page yet, so it suspends.
> 2. **The text becomes available.** If another document already needed the same page, both readers can share the answer.
> 3. **The reader runs again from the beginning.** This time the call returns the recorded text, so the reader can decide whether to extract line items.

That last step is **replay**. Your function starts from the beginning, so any code before the child call can run again. The important distinction is that running the reader again doesn't mean paying to recognize the page again.

## What if the recognition service is busy?

Suppose the first request fails and the recognition function's policy allows another attempt. The engine waits for the configured delay and tries recognition again. That's a **retry**. It spends another attempt on the child, and the provider may charge for another request.

When recognition succeeds, the parent replays as usual. Here's what you'd see in [function history](../reference/fn.md#inspect-missing-results) if the page didn't need any further processing:

| Execution | Function       | Attempt | What happened                         |
| --------- | -------------- | ------- | ------------------------------------- |
| First     | Read document  | 1       | Suspended to wait for text            |
| Second    | Recognize text | 1       | Service was busy                      |
| Third     | Recognize text | 2       | Returned text                         |
| Fourth    | Read document  | 1       | Used the text and returned the result |

The two questions (read the document and recognize the text) give us **two invocations**. The worker ran four times, so there are **four executions**. Only **three attempts** count toward the retry budgets: replay continued the reader's first attempt, while the recognition service needed a second attempt. Disabling retries on the reader would still allow it to finish. Disabling retries on the recognition function would leave the reader with a failure to handle.

## What can safely run again?

Read your parent function from the beginning to the first child call. Anything you do there can happen again. If you send an email before asking for the text, replay can send it a second time. If you generate a new random ID for the child on each run, the reader may keep asking for an answer it has never seen.

Pass values that must stay the same into the parent. Put external requests in functions that don't call children. Those requests can still repeat after a failure, so use a stable identifier the destination can recognize. For writes that follow changes to a query, consider an [outbox](../reference/outbox.md).

Try [reading a document with repeated pages](../functions.md) to see the history yourself. See [Execution and recovery](execution-and-recovery.md) for what happens when a worker stops before reporting a result.
