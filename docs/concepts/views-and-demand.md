# Views and demand

A view keeps the answer to a query ready before anyone asks for it. That choice determines when your pipeline starts work, including work you pay for.

## Who needs the answer, and when?

An analyst running a monthly report can wait for it to finish. A support team opening a dashboard wants the current counts immediately. Both can use the same query.

| If you want to… | Use | When the work starts |
| --- | --- | --- |
| Run a report once | `query` | When you ask |
| Open a dashboard with results ready | A view | As the pipeline processes data, even with no readers |
| Update another system | An outbox | As the pipeline processes data, even with no readers |

Tractorbeam calls the need for a result **demand**. When you run a query once, you ask for an answer based on the input available at that point. A view or an outbox makes a standing request: keep computing this result as new data arrives. Simply storing the query in a TypeScript variable does neither.

This matters when you import historical data. If you've registered a view that classifies every message, sending a year's worth of messages can start a year's worth of classifications before you ever open the dashboard. Check which rows reach the model before starting the import.

## Keep the right result ready

If the dashboard always shows totals but rarely shows individual sessions, keep the totals in a view. Query the sessions when someone opens a detail page. That second query can reuse the classifications behind the totals.

Now suppose you want to show a summary when someone opens a session. Knowing why a session failed doesn't tell you everything that happened in it. Generating the summary requires another model call.

If reviewers open only a few sessions, leave the summary in the detail query. The first reviewer waits for it, and you avoid paying to summarize sessions no one reads. If every session needs an immediate review, you might prefer to keep those summaries in a view too.

## Ready to read doesn't mean finished

A snapshot returns the rows available now. It doesn't wait for a model to answer. A session still awaiting classification can be missing from the count.

> 1. **Send** a batch. The engine accepts the input.
> 2. **Classify** the new messages. Readers can still see the previous count.
> 3. **Publish** each updated count as answers become available.

For a live dashboard, it's often fine to show the current count immediately and [follow changes](time-and-changing-data.md) as the remaining answers arrive. For an end-of-day report, you may need to know that the pipeline finished processing the day's last batch. In that case, wait on the [receipt](../reference/pipeline.md#send) from that batch before taking the snapshot.

Even then, a classifier that exhausted its retries won't contribute a row. If the report needs to account for every session, [check the outcomes](../trace-mining.md#account-for-the-missing-trace) alongside the count.

See [View](../reference/view.md) for declaration and schema options, or [Getting started](../getting-started.md#keep-the-count-current) to add a view to a query.
