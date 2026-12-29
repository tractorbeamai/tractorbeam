# Engines

The engine decides which calls can start, records their outcomes and makes those answers available to later queries. [Workers](../concepts/engines-and-workers.md) run the handlers. Choose storage based on which records you need after a restart.

| If you need to… | Use | What survives a restart? |
| --- | --- | --- |
| Start each test with an empty pipeline | SQLite with `filename: ":memory:"` | Nothing. Closing the connection discards the data and recorded answers. |
| Keep yesterday's results and resume unfinished work | `LocalPipelineEngine.layerSql` with a SQLite file | Reopen the same named pipeline in the same file to recover its history. |
| Send calls directly to a worker | [HTTP handler](worker.md#serve-it-over-http) | The engine keeps its history with persistent storage. |
| Run a worker that can only connect outbound | [Polling worker](worker.md#run-it-in-another-process) | Restarting a worker preserves the host's records. Restarting the in-memory example host loses them. |

## Run a program

Put a pipeline, its storage, its providers and the code that uses it in `tractorbeam.run.ts`. With `Analytics`, `Failures`, `Totals` and `ModelLive` from the [failure dashboard](../../examples/failures/src/Failures.ts):

```ts
import { SqliteClient } from "@effect/sql-sqlite-node";
import { LocalPipelineEngine } from "@tractorbeam/pipelines";
import * as Effect from "effect/Effect";

export default LocalPipelineEngine.run(
  Analytics,
  {
    storage: SqliteClient.layer({ filename: "analytics.db" }),
    providers: ModelLive,
  },
  Effect.gen(function* () {
    const analytics = yield* Analytics;
    const batch = Failures.insert([{ traceId: "a", message: "Request timed out" }]);
    yield* analytics.evaluate(batch);
    return yield* analytics.snapshot(Totals);
  }),
);
```

Then run it from the same directory:

```sh
npx tractorbeam run
```

| Option | What to supply |
| --- | --- |
| `storage` | A layer for the `SqlClient` that holds the pipeline's state. Use the filename `:memory:` to start empty each time. Functions can't see this client. |
| `providers` | One layer with every service that your functions, outboxes, resource limits and program need. Combine several with `Layer.mergeAll`, and give each its own dependencies, such as an HTTP client. Pass `Layer.empty` if nothing needs a service. |

If a service is missing, TypeScript reports the error on `providers` and names the service.

`run` returns an ordinary Effect with the type of your program's result and every way it can fail. Importing the file doesn't open the database, contact a provider or resume unfinished work. Those start when you run the Effect, and everything closes when the program ends. To run it from a test or another program, import it and pass it to `Effect.runPromise`.

### The `tractorbeam run` command

The command needs Node.js 24 or later, which runs TypeScript files without a build step. It looks for `tractorbeam.run.ts` in the current directory and runs its default export.

- It loads `.env` from the same directory first. A variable that's already set in your shell keeps its value.
- Arguments after `run` reach the program as `process.argv.slice(2)`. Put `--` before an argument that starts with a dash: `npx tractorbeam run -- --all`.
- If the program returns a value, the command prints it to standard output.
- If the program fails, the command prints the error to standard error and exits with code 1. Ctrl+C closes the database before exiting, with code 130.

A failed function call doesn't fail the program, because the pipeline [records it](fn.md#inspect-missing-results). Check for calls that didn't succeed and fail the program yourself if you want a nonzero exit code.

### Plan a change and run one query

The [context example](../../examples/context/tractorbeam.run.ts) passes `queries: { directory, lookup }` to `LocalPipelineEngine.run`. The names and flag schemas stay in the CLI. The database receives only the query you choose to evaluate. Adding a name creates no continuous work and requires no change to `Pipeline.make`.

```sh
npx tractorbeam query
npx tractorbeam plan
npx tractorbeam plan lookup --name "Solar Turbines"
npx tractorbeam query lookup --name "Solar Turbines"
npx tractorbeam inspect
```

`query` lists names without opening storage. `query lookup` evaluates the same query as `library.evaluate(lookup({ name: "Solar Turbines" }))`. `Query.makeParametric` takes a record of Effect schemas and a function that builds the query. Each field becomes a required string flag. Use `Schema.NumberFromString` to decode a numeric flag.

`plan` counts distinct inputs for views and outbox queries. Give it a query name to focus on that query and its upstream views. `required` counts inputs without a recorded call. An unanswered call can hide downstream inputs, so the count can grow as answers arrive. Resource estimates sum numeric request fields for those new inputs, before batching or retries. Values that aren't numbers, such as the string `"12"`, never count. A total that overflows fails the plan.

`inspect` shows the [execution profile](fn.md#count-attempts-and-retries) for each function and outbox across runs. Check `retries` even when `failed` is zero: a later attempt can succeed. A handler can send several provider requests or none, so these counts alone can't tell you what the provider billed.

Both commands import the entry file and open storage. They skip the program, providers and worker recovery. Keep side effects inside the Effect. Opening SQLite can create an empty file. `query` starts the live engine, so it can resume unfinished work even if the query itself needs no new calls.

### Check work from a script or coding agent

`npx @tractorbeam/pipelines guide` prints the guide without loading your application. It uses the SDK installed in your project or fetches it from npm if you haven't installed it yet. For a repeatable check, compare the plan before a change with the work the engine reports afterward:

```sh
npx tractorbeam plan lookup --name "Solar Turbines" --json
npx tractorbeam query lookup --name "Solar Turbines" --json
npx tractorbeam inspect --json
```

`plan` prints JSON on stdout. `includesFutureInserts` is false. When `downstreamInputsMayChange` is true, more inputs may appear as functions finish. `query` prints `rows` and a report for this execution. `inspect` prints cumulative counts across executions. Check the rows and compare `report.physicalCallsStarted` for the same query in a second process. Zero starts alone could mean a stored failure.

`npx tractorbeam run --json` preserves application output on stdout and writes the execution report to stderr. Application logs and errors can also appear on stderr. Use `Pipeline.withReport` when the caller needs the report as a value.

### Observe a local run

Wrap the Effect returned by `LocalPipelineEngine.run` with `program.pipe(Pipeline.onEvent(Effect.log))` to see physical calls start and finish. Keep observers short: the engine waits for them before continuing. `yield* program.pipe(Pipeline.withReport)` returns `{ value, report }`. `report.functions` counts starts and worker replies by function across the whole run. A retry can produce a failed reply and then a successful one for the same logical call.

`report.usage` lists the amounts reported during this run by physical call ID. For totals across runs, query the resource's `usage` relation or run `npx tractorbeam inspect`.

### Compare requests with usage

Suppose you reserve 1,000 tokens before a call, then the provider reports 750 input tokens and 80 output tokens. The reservation still counts toward the limit. Record the two measurements separately from the estimate:

```ts
const Model = Resource.make("Model", {
  request: Schema.Struct({ tokens: Schema.Int }),
  usage: Schema.Struct({ inputTokens: Schema.Int, outputTokens: Schema.NullOr(Schema.Int) }),
});
```

Declare `resources: (row) => [Model.request({ tokens: row.estimatedTokens })]` on the function, list `resources: [Model]` on the pipeline and provide `Model.layer()` to the engine. Inside the handler, call `yield* Model.recordUsage({ inputTokens: 750, outputTokens: 80 })` with the provider's counts. If you omit the `usage` schema, `recordUsage` accepts the same fields as `request`. The [AI helpers](ai.md#track-provider-tokens) can record counts automatically.

```ts
const requested = Query.from(Model.physicalCalls)
  .unnest((c) => ({ member: c.members }))
  .groupBy((c) => ({ physicalCallId: c.physicalCallId }))
  .aggregate((c) => ({ estimated: Query.sum(c.member.request.tokens) }));

const observed = Query.from(Model.physicalCalls)
  .unnest((c) => ({ amount: c.usage }))
  .groupBy((c) => ({ physicalCallId: c.physicalCallId }))
  .aggregate((c) => ({
    records: Query.count(),
    measured: Query.count(c.amount.outputTokens),
    inputTokens: Query.sum(c.amount.inputTokens),
    outputTokens: Query.sum(c.amount.outputTokens),
  }));

const comparison = Query.from(requested)
  .leftJoin(observed, (r, o) => Query.eq(r.physicalCallId, o.physicalCallId))
  .select(({ left, right }) => ({
    ...left,
    inputTokens: right.inputTokens,
    outputTokens: right.outputTokens,
  }));
```

Start with `Model.physicalCalls` to see every batch that used this resource in this pipeline, even if other pipelines share the budget. Each row has `physicalCallId`, `functionId`, `startedAt`, `status` (`Running`, `Completed`, `Rejected` or `Indeterminate` in `status._tag`) and two arrays:

- `members` has one `{ logicalCallId, attempt, request }` per input. The request holds the estimate charged when the batch started.
- `usage` contains the amounts passed to `recordUsage`, such as `[{ inputTokens: 750, outputTokens: 80 }]`. A measurement can cover the entire batch.

Aggregate the arrays separately before joining on `physicalCallId`. Expanding three inputs and two observations together produces six rows and triples the measured total. The left join also keeps starts with no measurements. If you only need observations, `Model.usage` gives you one `{ physicalCallId, functionId, sequence, amount }` per measurement. `sequence` distinguishes repeated measurements in one call.

Each call to `recordUsage` on a declared resource adds one row when the engine accepts the worker's reply, even if the function returned a typed failure or died. A retry can add more rows. Reusing an answer or redelivering the same completion adds none. A lost reply can leave no usage record.

Use `null` for an unknown count and zero only for a reported zero. For each numeric field, `inspect --json` shows how many usage rows exist (`records`), how many contain a value (`measured`) and the sum of known values (`total`).

A function can record usage only for the resources it declares. Recording it for another one is a defect, because history would have nowhere to keep the amount.

## Choose local storage

`LocalPipelineEngine.run` builds a layer for you. Build one yourself when your application already builds its own, when several pipelines share an engine or when functions run in a separate worker.

`LocalPipelineEngine.layerSql` takes an implemented pipeline or a worker. With `Analytics` and `ModelLive` from the [failure dashboard](../../examples/failures/src/Failures.ts):

```ts
import { SqliteClient } from "@effect/sql-sqlite-node";
import { LocalPipelineEngine } from "@tractorbeam/pipelines";
import * as Layer from "effect/Layer";

const Sqlite = LocalPipelineEngine.layerSql(Analytics).pipe(
  Layer.provide(SqliteClient.layer({ filename: "analytics.db" })),
  Layer.provide(ModelLive),
);
```

The classifier needs `ModelLive`. The engine needs a SQLite `SqlClient`. To reopen a pipeline after a restart, use the same file and pipeline name. On Cloudflare Workers, supply a [Durable Object's SQLite storage](../../examples/cloudflare-do/README.md) instead of the Node client.

Use `filename: ":memory:"` for a temporary database. SQLite discards its records when the connection closes. If you build two independent engines together, give each its own `SqliteClient.layer(...)`. Effect shares a connection when you reuse the same layer, so the engines would also share records and resource budgets.

If you assemble a [worker](worker.md) separately, pass it instead of `Analytics`. You'll get a `PipelineEngine` layer to provide to `Analytics.layer`.

## Share a quota across functions

If two functions use the same model account, giving each one the account's full quota can double your request rate. Declare one resource and include `resources: [Inference]` beside `run` in both implementations. List it under `resources` in the [pipeline](pipeline.md#declare-a-pipeline) too. Supply the limits when you build the engine so you can use different quotas in development and production.

```ts
import { Resource } from "@tractorbeam/pipelines";
import * as Schema from "effect/Schema";

const Inference = Resource.make("Inference", {
  request: Schema.Struct({ tokens: Schema.Finite, organizationId: Schema.String }),
});

const InferenceLive = Inference.layer(
  Resource.maxConcurrency(8),
  Resource.maxRequests(600, "1 minute"),
  Resource.tokenBucket({ limit: 100_000, window: "1 minute", tokens: (d) => d.tokens }),
  Resource.fairShare((d) => d.organizationId),
);
```

Provide `InferenceLive` to the local engine with `Layer.provide(InferenceLive)`. The array form reads `tokens` and `organizationId` directly from each input. When two functions have different inputs, they can still share the same quota. For example, one function has a token estimate and another estimates 300 tokens per page and needs a GPU slot:

```ts
const GPU = Resource.make("GPU");

const Classify = Fn.make("Classify", {
  input: Schema.Struct({ text: Schema.String, estimate: Schema.Natural, org: Schema.String }),
  output: Schema.String,
  resources: (row) => [Inference.request({ tokens: row.estimate, organizationId: row.org })],
  run: ({ text }) => classify(text),
});

const Extract = Fn.make("Extract", {
  input: Schema.Struct({ url: Schema.String, pages: Schema.Natural, owner: Schema.String }),
  output: Schema.String,
  resources: (doc) => [
    GPU,
    Inference.request({ tokens: Query.mul(doc.pages, 300), organizationId: doc.owner }),
  ],
  run: ({ url }) => extract(url),
});
```

Here `classify` and `extract` return Effects from your application. Provide `GPU.layer(Resource.maxConcurrency(2))` alongside `InferenceLive` to allow two extractions at once. Both functions share the eight inference slots.

Tractorbeam calls `resources` once when you define the implementation. Its argument contains expressions like those in `Query.select`. The list of resources stays fixed. Use scalar expressions such as `Query.caseWhen` to vary the amount per input. Requests can't call other functions, read another row or use window calculations. Planning and scheduling use the same expressions, once per logical input even in a batch.

A batch of ten inputs takes one of the eight slots and counts as one request in the trailing minute. The bucket starts full, refills continuously and charges the sum of the ten estimates when the batch starts. Completion releases the slot. It doesn't refund tokens or requests. A retry spends capacity again. These are your estimates, independent of what the provider bills.

`fairShare` keeps each batch within one organization and favors the least recently served organization. `exclusive` prevents overlapping work for the same key, including duplicates within a batch. `prefixAffinity((d) => d.prefix, "1 minute")` favors batches with more recently used prefixes by proportion. All limits must pass. Earlier preferences take priority, and queue order breaks ties. Use `Resource.all(...)` to reuse a group of policies.

For a custom rule, `Resource.policy` builds a query over the resource across **all pipelines** sharing the engine:

| Input | One row for | Fields |
| --- | --- | --- |
| `batch` | Each proposed input | `{ request }` |
| `queued` | Each queued input | `{ request }` |
| `running` | Each physical call holding a slot | `{ sequence, physicalCallId, startedAt, members: [{ request }] }` |
| `physicalCalls` | Each physical call that started, including running calls | `{ sequence, physicalCallId, startedAt, members: [{ request }] }` |
| `clock` | The current time in milliseconds | `{ now }` |

`sequence` numbers physical calls in the order the engine started them, across pipelines. Count rows in `running` to measure occupied slots. To measure tokens reserved by those calls, expand `members` and sum `request.tokens`. Return exactly one row with one or more of these columns:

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

A function's [timeout](fn.md#implementation-options) and [retry policy](fn.md#declaration-options) apply wherever you run it. The defaults are one attempt and no timeout. A timeout limits how long the engine waits for one physical call. It doesn't set a deadline for the entire evaluation.

| Deployment | What to allow for |
| --- | --- |
| In-process worker | The timeout includes checking the reply. Blocking JavaScript can prevent the worker from stopping promptly. |
| HTTP handler | The timeout includes the round trip to the handler. A [disconnect](worker.md#when-a-worker-disconnects) can end an attempt early. |
| Polling worker | A call can wait indefinitely for an available worker without using an attempt. Once it starts, the timeout includes network time to return the answer. |

For example, with `timeout: "5 seconds"` and `retry: { maxAttempts: 3, initialDelay: "1 second" }`, the first retry waits one second and the second waits two. Each physical call gets its own five-second timeout.

Suppose two inputs in a batch succeed and the third returns a typed failure. The engine keeps both successes and retries just the third input.

If the worker returns only two answers for three inputs, the engine can't tell which answer belongs to which input. It reports an `EngineError` and marks those inputs `Stopped`. Fix the handler and reopen the pipeline with its saved history. Tractorbeam retries unfinished logical calls with attempts left. You don't need to resend the inputs.

After the last attempt, a typed failure gives the logical call the `Failed` status. A missing reply leaves it `Indeterminate`: the provider might have processed the request even though you have no answer. Repeating a query doesn't reset the attempt budget. Inspect [function history](fn.md#inspect-missing-results) to see why a result is missing. [Outbox delivery](outbox.md#failed-deliveries) has its own retry policy.

## Storage and recovery

When you [evaluate an insert](pipeline.md#insert-a-batch) with `wait: false`, the engine has committed your input by the time you get the evaluation. A worker might still be classifying it, or a destination might still be waiting for an update. With persistent storage, reopen the same named pipeline to [resume after a crash](../recovery.md) without sending the data again.

- Recorded answers remain available. Interrupted in-process and direct HTTP physical calls count as attempts with unknown outcomes. If another attempt remains, the full retry delay starts again when you reopen the pipeline. Otherwise the logical call is `Indeterminate`, or `Failed` if its last attempt reported a typed failure.
- A function waiting for another function can [replay](../concepts/replay-and-retry.md) within the same attempt. The child keeps its own retry budget.
- Pending deliveries keep their IDs and attempt counts. An outbox that exhausted its attempts stays stopped.
- With a [keyed inbox](inbox.md#identify-a-record), you can send the same records again to wait for their processing without appending another copy. An unkeyed inbox appends every occurrence.

**Persistent storage keeps quota history across pipelines.** If a backfill spends the last token before a restart, a live pipeline must wait for the bucket to refill even if you reopen it first. Each retry needs fresh capacity. The engine records the request it authorized. Your provider may bill a different amount.

Use one engine writer per store. The local engine retains history and can read it again as results change. Test with a representative amount of data: storage and processing time can grow even when you reuse every model answer.

Start with a fresh SQLite file. The local engine doesn't migrate files from incompatible engine versions or check that new pipeline declarations match existing data. If you change to an incompatible schema, use a new file and account for the cost of [processing the history again](../models.md#estimate-a-backfill-before-you-run-it).
