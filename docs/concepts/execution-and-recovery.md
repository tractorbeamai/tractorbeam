# Execution and recovery

Suppose your application sends a batch of documents to a pipeline that extracts their titles and updates a search index. The process stops halfway through. You want to finish indexing the documents without paying for the same extraction twice or creating duplicate search results.

To decide what to do next, you need to know how far each operation got. The engine keeps separate records for the input it accepted, the functions it ran and the changes it delivered.

## What did the engine record?

> 1. **Input commits.** With `wait: false`, the sender gets an evaluation at this point. A keyed inbox skips records it has already accepted.
> 2. **A worker runs the function.** The provider may have processed the request before the engine sees a reply.
> 3. **The engine records the outcome.** Other queries can reuse it. A successful answer can change a view or produce a delivery.
> 4. **The destination acknowledges the write.** Until the engine records that acknowledgement, the destination may see the same delivery again.

[Persistent storage](../reference/engines.md#storage-and-recovery) lets the engine reopen its records after a restart. It can't reconstruct what happened inside a remote service from a missing reply. SQLite in memory loses those records when the connection closes.

## Retry the operation that failed

If you might lose the reply, [key the inbox](../reference/inbox.md#identify-a-record) by document ID and revision. You can resend a page of documents, even if the page now includes new edits. The engine accepts each revision once. Without a key it appends every occurrence.

If the extractor stops halfway through a document, the engine may have no answer to reuse. The function's [retry policy](../reference/fn.md#implementation-options) determines whether it can try again. The provider may already have done the work, so a second attempt can cost money even if you only see one answer.

If the engine recorded the title but the search index didn't acknowledge the write, the outbox can deliver the changes again without rerunning extraction. The index might already have applied them. That's why the outbox sends the same delivery ID on every attempt.

When the destination supports transactions, store the delivery ID and apply the changes in the same transaction. If you save the ID first and the process stops before the write, the next attempt will skip a write that never happened. If you write first and lose the ID, the next attempt can apply the change twice.

## Check progress separately from success

By default, evaluating an insert waits for processing through that batch, up to the point where its changes are in the outbox. The search index may receive them a moment later. A document that the extractor couldn't read can be missing from the index even after the wait succeeds. Check the [function outcomes](../reference/fn.md#inspect-missing-results) to tell a failed extraction from one that's still running.

See [Recover after a failure](../recovery.md) for restart scenarios and [Pipeline](../reference/pipeline.md#evaluate) for when to wait.
