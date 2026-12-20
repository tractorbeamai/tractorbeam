# AI application engineer

**Decision:** Can I ship a feature that keeps working as new data arrives, using the application code I already have?

They can get a useful answer from a model for one conversation. They may already have a TypeScript service, a database and a job queue. The hard part starts when the answer depends on something that changes after the conversation ends.

## What they need to know

Take a support team reviewing an agent's promises. A model can identify a promised refund, but only the payments system can tell whether it went through. A nightly job leaves reviewers looking at stale cases. Rereading every conversation after each payment update costs too much.

- Where do I put my existing model call, and how do I supply my own provider?
- How does a payment update change the review queue without another model call?
- How can I tell if the queue is empty because nothing went wrong or because the model failed?

## What would convince them

Show one item entering and leaving a real review queue. Keep the conversation fixed, change the business records and count model calls. Let them run it without credentials. Introduce the TypeScript declarations as they need each one, without assuming a background in databases or Effect.

The [tour audit](../docs/changes.md) exercises this pattern with a rescheduled appointment. The most useful result is that four booking updates need no further inference.
