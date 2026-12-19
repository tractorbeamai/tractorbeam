# Engines

An **engine** registers a pipeline and runs it. It stores inbox rows, decides which function calls each query needs, sends them to a [worker](worker.md), records the outcomes and publishes views and outbox deliveries. Every engine gives the same rows for the same input facts and recorded outcomes; they differ in where state lives and what survives a restart.

| Engine | Import | State | Use it for |
| --- | --- | --- | --- |
| `layerMemory` | `@tractorbeam/engine` | Process memory. Closing the layer loses everything, including receipts. | Tests and examples. |
| `SqlPipelineEngine.layer` | `@tractorbeam/engine-sql` | An Effect `SqlClient`, such as a SQLite file. | Reopening a pipeline after a restart, with one writer. |
| `Assignments.makeMemory(...).engine` | `@tractorbeam/engine/Assignments` | Process memory, with a shared work queue. | Running handlers in [other processes](worker.md#run-it-in-another-process) and trying resource policies. |

## Choose a local engine

Both local engines take an implemented pipeline, or a worker:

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

## How the local engines run

- `send` commits the receipt, inputs, demand, current results and delivery obligations together. Workers run outside that transaction. Each execution transition recomputes the installed queries over the full inbox history.
- Use one writer per pipeline and storage. Local batches retry independently. Each outbox delivers in order and retries without another input.
- Reopening a SQLite pipeline resumes unfinished work. A started attempt counts even if the worker never replied. If no attempts remain, the call is `indeterminate`.
- `subscribe` polls storage for new versions.
- The engines store every version of each relation. They don't compact.
- They don't check or migrate stored state when the pipeline's declarations change. Start with fresh storage after a change.
- They enforce [function timeouts and retries](fn.md#implementation-options) in process. An unbounded function can block `receipt.await`.
- They flush finite batches immediately, regardless of `batch.maxWait`.
- A function with `resources` fails dispatch, because only the assignment queue admits resources.

## Resources and scheduling are experimental

`Resource` and `Scheduler` are marked unstable. Only the assignment queue enforces resources, and its accounting lives in memory.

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
| `{ status: "waiting", recheckAt? }` | Not yet. The queue checks again after a change, or at `recheckAt`. |
| `{ status: "impossible" }` | The batch can never run. The submission fails with `Unschedulable`. |

```ts
const occupancy = Query.from(Inference.active).aggregate((a) => ({
  slots: count(distinct(a.grant)),
}));

const InferenceLive = Inference.layer(({ read }) =>
  read(occupancy)[0]!.slots < 8 ? { status: "ready" } : { status: "waiting" },
);
```

`Resource.all(...policies)` combines policies: any `impossible` wins, then any `waiting`, otherwise `ready` with the preferences summed. Provide the resource layers to `Assignments.makeMemory`. [examples/scheduling/Scheduling.ts](../../examples/scheduling/Scheduling.ts) has policies for concurrency, a token bucket, tenant fair share, document locks and prompt cache warmth.

`Scheduler.Scheduler` selects which pending calls form the next batch. The default, `Scheduler.fifo`, packs adjacent compatible calls up to `batch.maxSize` and picks the eligible batch with the highest preference.
