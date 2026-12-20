# Engines

Choose an **engine** by what you need to keep after a restart and where your [workers](worker.md) run. If losing yesterday's classifications means paying to read every transcript again, use SQLite. If you need a shared queue for remote workers, the experimental queue keeps state in memory. It doesn't give you SQLite recovery.

The engine stores inbox rows, requests the calls a query needs, records outcomes and publishes results. The same facts and recorded outcomes give the same rows across engines.

| Engine | Import | State | Use it for |
| --- | --- | --- | --- |
| `layerMemory` | `@tractorbeam/engine` | Process memory. Closing the layer loses everything, including receipts. | Tests and examples. |
| `SqlPipelineEngine.layer` | `@tractorbeam/engine-sql` | An Effect `SqlClient`, such as a SQLite file. | Reopening a pipeline after a restart, with one writer. |
| `Assignments.makeMemory(...).engine` | `@tractorbeam/engine/Assignments` | Process memory, with a shared work queue. | Running handlers in [other processes](worker.md#run-it-in-another-process) and trying resource policies. |

## Choose a local engine

Both local engines take an implemented pipeline or a worker. With `Analytics` and `ModelLive` from [Getting started](../getting-started.md):

```ts
import { SqliteClient } from "@effect/sql-sqlite-node";
import { layerMemory } from "@tractorbeam/engine";
import { SqlPipelineEngine } from "@tractorbeam/engine-sql";

const Memory = layerMemory(Analytics).pipe(Layer.provide(ModelLive));

const Sqlite = SqlPipelineEngine.layer(Analytics).pipe(
  Layer.provide(SqliteClient.layer({ filename: "analytics.db" })),
  Layer.provide(ModelLive),
);
```

Given a pipeline, they return the pipeline's own layer and require the services its handlers need. Given a [worker](worker.md), they return a `PipelineEngine` layer to provide to `Analytics.layer`. `SqlPipelineEngine.layer` also requires a `SqlClient`.

## Function attempts

All three engines use the [implementation's timeout and retry policy](fn.md#implementation-options). The defaults are one attempt and no timeout. These limits apply to function execution, not to the total time a receipt or query can take.

| Deployment | What the timeout covers |
| --- | --- |
| Memory or SQL with in-process handlers | One physical invocation, including reply validation. The engine requests interruption on timeout. It cannot preempt blocking JavaScript. |
| Assignment queue with an outbound or forwarding slot | From admission until the host accepts the report, including network time. Waiting for capacity or a slot costs no attempt and has no deadline. A [lost grant](worker.md#when-a-slot-loses-contact) can end the attempt sooner. |

For example, with `timeout: "5 seconds"` and `retry: { maxAttempts: 3, initialDelay: "1 second" }`, the first retry waits one second and the second waits two. Only inputs with a typed failure or no reply retry. If two of three inputs succeed, the engine keeps both successes. A malformed batch reply is a processing error, not a retryable function result.

After the last attempt, a typed failure is a recorded outcome. A missing reply leaves an `indeterminate` call with no outcome. Repeating a query doesn't reset the attempt budget. Inspect `logicalCalls` and `attempts` to see why a result is missing. [Functions](../functions.md) explains sharing and nested calls. [Outbox delivery](outbox.md#failed-deliveries) has its own retry policy.

## Storage and recovery

`send` commits the receipt, inputs, demand, current results and pending deliveries together. Workers run outside that transaction. All three engines recompute installed queries over the full inbox history on execution transitions, retain every relation version without compaction and poll for [subscription](pipeline.md#subscribe) updates. Use one writer per pipeline and storage.

Reopen the same pipeline name against the same SQLite file to resume without another `send`:

- The engine reuses recorded outcomes and queues unfinished work. A started attempt counts even without a reply. If budget remains, the next attempt waits its full backoff after reopening. Otherwise an interrupted running call is `indeterminate`.
- A parent suspended on children resumes within the same attempt. The engine reuses finished children and applies the interrupted child's own retry policy.
- Pending deliveries keep their IDs and attempt counts. An exhausted outbox stays stopped. Resend the original inbox batch ID to get a fresh receipt wait; in-memory handles don't survive restart.

There is no automatic plan compatibility check or migration. Use fresh storage for incompatible declarations. The assignment queue has no SQL persistence. To supply storage for the local interpreter, see the unstable [SnapshotStorage](../../packages/engine/src/SnapshotStorage.ts) adapter and the [SQL implementation](../../packages/engine-sql/src/internal/sqlDatabase.ts).

## Resources and scheduling are experimental

`Resource` and `Scheduler` are unstable exports of `@tractorbeam/sdk`. Only the assignment queue enforces resources, and its accounting lives in memory. Dispatching a function with `resources` directly on a local engine is a defect.

A **resource** is shared capacity that a function call must acquire before it runs, such as model tokens or a GPU slot. Declare one with an optional demand schema, and require it from an implementation:

```ts
const Inference = Resource.make("Inference", Schema.Struct({ tokens: Schema.Finite }));

const Embed = Fn.make("Embed", {
  input: Schema.Struct({ text: Schema.String, estimatedTokens: Schema.Finite }),
  output: Schema.Array(Schema.Finite),
});

const EmbedLive = Embed.toLayer({
  resources: [Inference.require({ tokens: "estimatedTokens" })],
  run: ({ text }) => Effect.succeed([text.length]),
});
```

List the resource itself in `resources` when the input already has the demand's fields. A resource with no demand schema, such as `Resource.make("GPU")`, counts slots only.

A **policy** decides whether one proposed batch can run now. Provide it with `resource.layer(policy)`. A policy receives the batch's `demands`, the clock as `now` in milliseconds, and `read`, which evaluates a query over the resource's tables:

| Table               | Rows                                                                   |
| ------------------- | ---------------------------------------------------------------------- |
| `resource.pending`  | One demand per queued input.                                           |
| `resource.admitted` | Every admitted demand with its `grant` number and admission time `at`. |
| `resource.active`   | Admitted demands whose grant still holds a slot.                       |

It returns one of these:

| Status | Meaning |
| --- | --- |
| `{ status: "ready", preference? }` | The batch can run now. Higher preference wins among ready batches. |
| `{ status: "waiting", recheckAt? }` | Check again after a queue change or at a future absolute time in milliseconds. Without either, work can wait indefinitely. |
| `{ status: "impossible" }` | This grouping can never run. FIFO halves the batch and tries again. An impossible single input at submission rejects the submission with `Unschedulable`. |

```ts
const occupancy = Query.from(Inference.active).aggregate((a) => ({
  slots: count(distinct(a.grant)),
}));

const InferenceLive = Inference.layer(({ read }) =>
  read(occupancy)[0]!.slots < 8 ? { status: "ready" } : { status: "waiting" },
);
```

This limits concurrency to eight physical calls. `Embed` runs one input per call. If you enable batching, a batch of four charges four demands under one grant. Completion releases the grant from `active` but keeps the charges in `admitted`. A retry spends again. Policy queries can read the resource's tables but cannot call functions.

`Resource.all(...policies)` combines policies: any `impossible` wins, then any `waiting` with the earliest future recheck, otherwise `ready` with the preferences summed. Provide the resource layers when building the queue:

```ts
import * as Assignments from "@tractorbeam/engine/Assignments";
import { Worker } from "@tractorbeam/sdk";

const makeQueue = Assignments.makeMemory(Worker.make(EmbedLive).rpcs).pipe(
  Effect.provide(InferenceLive),
);
```

[Scheduling.ts](../../examples/scheduling/Scheduling.ts) has policies for concurrency, a token bucket, tenant fair share, document locks and prompt cache warmth.

`Scheduler.fifo` packs adjacent inputs from the same submission with matching batch keys up to `batch.maxSize`. It picks the highest-preference ready batch, breaking ties in queue order. All three engines flush finite batches without waiting for `batch.maxWait`.

Provide a `Scheduler.Scheduler` policy to change selection. Its `select` receives `pending`, `now` and `evaluate`. Return an Effect with a nonempty list of distinct pending IDs in `{ calls }`. The engine checks compatibility and size; the queue rechecks resources before admitting the batch. Only a queue selector can return `undefined` to wait. Local selectors must choose a batch until the finite input is exhausted.
