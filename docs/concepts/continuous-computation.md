# Continuous computation

When you run a query, you get an answer based on the data you have at that moment. For a report you intend to read once, that may be all you need. For a queue of issues someone needs to resolve, the answer can be out of date by the time they open it.

With **continuous computation**, you describe which rows belong in the result. As you send new data, Tractorbeam works out what to add and what to remove. You can use the same definition to process a year of history and to keep the result current as new events arrive.

## Start with the result

Suppose you want to find conversations where a customer is still waiting for a refund. You need two facts: the agent promised a refund, and the payment hasn't gone through. They come from different places and can arrive in either order.

> **Conversation** → **Extract the promise** → **Promised refunds**
>
> **Payment events** → **Latest payment status** → **Completed refunds**

Use the refund ID from your application to match each promise to a payment. A promise belongs in the queue for as long as there's no matching completed refund.

If the model finds a promise before you receive payment confirmation, the promise enters the queue and stays there until the confirmation arrives. If you already have the confirmation by the time the model answers, the promise never enters the queue. You don't have to write separate handlers for these two cases. The same rule describes the right answer in both orders.

## Separate what changes from what costs money

The payment tells you whether the customer is still waiting. It tells you nothing about what the agent said. Give the model just the conversation, then compare its answer with the payments in a query. Each payment can change the queue without another model call.

You could give the model both records and ask whether the case needs review. But now a payment update changes the input to the model, even when the conversation hasn't changed. By separating the two questions, you can make the part that changes frequently a comparison of IDs rather than another round of inference.

This is also why reusing an answer can save money even when the engine reads the data again. Processing a longer history can take more time, but the local engine can use [recorded function results](functions-and-shared-work.md) without paying for the same model inputs again.

## Decide how people will use the result

A support team opening a queue needs the current rows. A reporting system might need a notification whenever a row enters or leaves. Both can use the same query. A [view](when-queries-run.md) keeps the rows available to read. An [outbox](../reference/outbox.md) delivers the changes.

## What can you infer from a missing record?

The queue tells you which promises have no **recorded** completion. If the payments feed is an hour behind, some of those customers may already have their money.

That distinction matters if you plan to act on the result. A support agent might be happy to check the payment system before replying. An automated reminder could go to the wrong customer. If your payment system reports how far it has processed events, you can use that information to hold back reminders until the feed has caught up.

Start with [Getting started](../getting-started.md) to run a pipeline, or continue to [Queries and results](queries-and-results.md).
