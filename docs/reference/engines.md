# Engines

The engine decides which calls can start, records their outcomes and makes those answers available to later queries. [Workers](../concepts/engines-and-workers.md) run the handlers. Choose storage based on which records you need after a restart.

| If you need to… | Use | What survives a restart? |
| --- | --- | --- |
| Start each test with an empty pipeline | SQLite with `filename: ":memory:"` | Nothing. Closing the connection discards the data and recorded answers. |
| Keep yesterday's results and resume unfinished work | `LocalPipelineEngine.layerSql` with a SQLite file | Reopen the same named pipeline in the same file to recover its history. |
| Send calls directly to a worker | [HTTP handler](worker.md#serve-it-over-http) | The engine keeps its history with persistent storage. |
| Run a worker that can only connect outbound | [Polling worker](worker.md#run-it-in-another-process) | Restarting a worker preserves the host's records. Restarting the in-memory example host loses them. |

## Choose local storage

`LocalPipelineEngine.layerSql` takes an implemented pipeline or a worker. With `Analytics` and `ModelLive` from the [failure dashboard](../../examples/failures/src/Failures.ts):

```ts
import { SqliteClient } from "@effect/sql-sqlite-node";
import { LocalPipelineEngine } from "@tractorbeam/sdk";
import * as Layer from "effect/Layer";

const Sqlite = LocalPipelineEngine.layerSql(Analytics).pipe(
  Layer.provide(SqliteClient.layer({ filename: "analytics.db" })),
  Layer.provide(ModelLive),
);
```

The classifier needs `ModelLive`. The engine needs a SQLite `SqlClient`. To reopen a pipeline after a restart, use the same file and pipeline name. On Cloudflare Workers, supply a Durable Object's SQLite storage instead of the Node client.

Use `filename: ":memory:"` for a temporary database. SQLite discards its records when the connection closes. If you build two independent engines together, give each its own `SqliteClient.layer(...)`. Effect shares a connection when you reuse the same layer, so the engines would also share records and resource budgets.

If you assemble a [worker](worker.md) separately, pass it instead of `Analytics`. You'll get a `PipelineEngine` layer to provide to `Analytics.layer`.

## Share a quota across functions

If two functions use the same model account, giving each one the account's full quota can double your request rate. Declare one resource and include `resources: [Inference]` beside `run` in both implementations. Supply the limits when you build the engine so you can use different quotas in development and production.

```ts
import { Resource } from "@tractorbeam/sdk";
import * as Schema from "effect/Schema";

const Inference = Resource.make("Inference", {
  demand: Schema.Struct({ tokens: Schema.Finite, organizationId: Schema.String }),
});

const InferenceLive = Inference.layer(
  Resource.maxConcurrency(8),
  Resource.maxRequests(600, "1 minute"),
  Resource.tokenBucket({ limit: 100_000, window: "1 minute", tokens: (d) => d.tokens }),
  Resource.fairShare((d) => d.organizationId),
);
```

Provide `InferenceLive` to the local engine with `Layer.provide(InferenceLive)`. Each input supplies `tokens` and `organizationId`. If your input calls the estimate `estimatedTokens`, use `Inference.require({ tokens: "estimatedTokens", organizationId: "organizationId" })` in the resources array. For limits that need no input fields, use `Resource.make("GPU")`.

A batch of ten inputs takes one of the eight slots and counts as one request in the trailing minute. The bucket starts full, refills continuously and charges the sum of the ten estimates when the batch starts. Completion releases the slot. It doesn't refund tokens or requests. A retry spends capacity again. These are your estimates, independent of what the provider bills.

`fairShare` keeps each batch within one organization and favors the least recently served organization. `exclusive` prevents overlapping work for the same key, including duplicates within a batch. `prefixAffinity((d) => d.prefix, "1 minute")` favors batches with more recently used prefixes by proportion. All limits must pass. Earlier preferences take priority, and queue order breaks ties. Use `Resource.all(...)` to reuse a group of policies.

For a custom rule, `Resource.policy` builds a query over the proposed inputs (`candidate`), queued inputs (`pending`), running inputs (`active`), all starts (`admitted`) and `clock`. Each input row has `demand`. Running and admitted rows also carry a shared batch number `grant` and start time `at`. The clock has one row with `now` in milliseconds. Return exactly one row with one or more of these columns:

| Column | Effect |
| --- | --- |
| `fits` | False asks the engine to split the batch. A single input that cannot fit fails. |
| `eligible` | False waits for a change. A rule that always returns false can block work indefinitely. |
| `readyAt` | Wait until at least this absolute time in milliseconds, then check again. |
| `score` | Prefer higher numbers among batches that can start. |

### Share capacity across pipelines

Suppose a review backfill and a live trace classifier use the same model account. With eight slots, six requests from the backfill leave two for the classifier. The pipelines still keep separate inputs, answers and retry histories.

A deployment is the engine and its storage. Import the same `Inference` declaration in both implementations and provide one engine to both pipelines. For example, if `Extract` and `Classify` are their only handlers:

```ts
const Live = Layer.merge(ProductReviews.layer, TraceAnalytics.layer).pipe(
  Layer.provide(LocalPipelineEngine.layerSql(Worker.make(Extract, Classify))),
  Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
  Layer.provide(InferenceLive),
);
```

The name in `Resource.make("Inference", ...)` identifies the resource within the deployment. Declare it once. For two independent accounts, use different names even if both have the same limits. Building a separate engine for each pipeline gives each the full quota, even if you supply the same `InferenceLive` to both. Check [what survives a restart](#storage-and-recovery) before running a backfill.

## Function attempts

The [function's timeout and retry policy](fn.md#implementation-options) applies wherever you run it. The defaults are one attempt and no timeout. A timeout limits how long the engine waits for one physical call. It doesn't set a deadline for the entire evaluation.

| Deployment | What to allow for |
| --- | --- |
| In-process worker | The timeout includes checking the reply. Blocking JavaScript can prevent the worker from stopping promptly. |
| HTTP handler | The timeout includes the round trip to the handler. A [disconnect](worker.md#when-a-worker-disconnects) can end an attempt early. |
| Polling worker | A call can wait indefinitely for an available worker without using an attempt. Once it starts, the timeout includes network time to return the answer. |

For example, with `timeout: "5 seconds"` and `retry: { maxAttempts: 3, initialDelay: "1 second" }`, the first retry waits one second and the second waits two. Each physical call gets its own five-second timeout.

Suppose two inputs in a batch succeed and the third returns a typed failure. The engine keeps both successes and retries just the third input.

If the worker returns only two answers for three inputs, the engine can't tell which answer belongs to which input. It reports an `EngineError` and marks those inputs `Stopped`. Fix the handler and reopen the pipeline with its saved history. Tractorbeam retries unfinished calls with attempts left. You don't need to resend the inputs.

After the last attempt, a typed failure gives the call the `Failed` status. A missing reply leaves the call `Indeterminate`: the provider might have processed the request even though you have no answer. Repeating a query doesn't reset the attempt budget. Inspect [function history](fn.md#inspect-missing-results) to see why a result is missing. [Outbox delivery](outbox.md#failed-deliveries) has its own retry policy.

## Storage and recovery

When you [evaluate an insert](pipeline.md#insert-a-batch) with `wait: false`, the engine has committed your input by the time you get the evaluation. A worker might still be classifying it, or a destination might still be waiting for an update. With persistent storage, reopen the same named pipeline to [resume after a crash](../recovery.md) without sending the data again.

- Recorded answers remain available. Interrupted in-process and direct HTTP calls count as attempts with unknown outcomes. If another attempt remains, the full retry delay starts again when you reopen the pipeline. Otherwise the call is `Indeterminate`, or `Failed` if its last attempt reported a typed failure.
- A function waiting for another function can [replay](../concepts/replay-and-retry.md) within the same attempt. The child keeps its own retry budget.
- Pending deliveries keep their IDs and attempt counts. An outbox that exhausted its attempts stays stopped.
- With a [keyed inbox](inbox.md#identify-a-record), you can send the same records again to wait for their processing without appending another copy. An unkeyed inbox appends every occurrence.

**Persistent storage keeps quota history across pipelines.** If a backfill spends the last token before a restart, a live pipeline must wait for the bucket to refill even if you reopen it first. Each retry needs fresh capacity. The engine records the demand it authorized. Your provider may bill a different amount.

Use one engine writer per store. The local engine retains history and can read it again as results change. Test with a representative amount of data: storage and processing time can grow even when you reuse every model answer.

Start with a fresh SQLite file. The local engine doesn't migrate files from incompatible engine versions or check that new pipeline declarations match existing data. If you change to an incompatible schema, use a new file and account for the cost of [processing the history again](../models.md#estimate-a-backfill-before-you-run-it).
