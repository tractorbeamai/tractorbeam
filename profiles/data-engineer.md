# Data engineer

**Decision:** Can I trust this result as new facts, corrections and late events arrive?

They know SQL, backfills and change feeds. They may already keep warehouse tables current. Adding a model to a transformation raises a new question: what does a missing row mean when a call can take minutes or fail?

## What they need to know

Suppose a dashboard counts failures by reason. Two traces contain the same message. The exporter sends them in separate batches, then resends the first batch after losing its acknowledgement. The dashboard should count two failures, even if the classifier ran once and the inbox received three submissions.

- What distinguishes a duplicate delivery from another occurrence of the same fact?
- Which revision wins when an older update arrives after a cancellation?
- Can I tell which inputs are still waiting for a result and which failed?
- How do I switch from a snapshot to live updates without missing a change?

## What would convince them

Put the input rows, inferred TypeScript result and actual output beside the query. Walk through a correction and show exactly which rows leave and enter the result. Identify the point from which a reader can resume and whether it sees every event or only the net change.

Use [changing results](../docs/changes.md) for revisions and duplicate rows, and [extraction coverage](../docs/trace-mining.md#account-for-the-missing-trace) to explain how to find a failed invocation even when it contributes no result.
