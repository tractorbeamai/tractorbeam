# LocalPipelineEngine

[LocalPipelineEngine](packages/sdk/src/internal/localPipelineEngine.ts) runs a pipeline in your process. Use it when the input history fits in memory and one writer can handle the pipeline. It evaluates queries in TypeScript over full snapshots and saves state in [memory](packages/sdk/src/internal/storage.ts) or [SQL](packages/sdk/src/internal/sqlStorage.ts). Neither the storage format nor the cost of recomputing a snapshot defines the [programming model](ENGINE.md).

## Run locally or reopen a file

| Layer | Evaluation | Lifetime and costs |
| --- | --- | --- |
| `LocalPipelineEngine.layerMemory(pipeline)` | Full snapshots, in-process worker | Tests and examples. No SQL client. Closing the layer loses all state, including receipts. |
| `LocalPipelineEngine.layerSql(pipeline)` | Same evaluator with Effect SQL | A file-backed SQLite client can reopen a named pipeline. Stores full versions and polls for changes. One writer. |

Import `{ LocalPipelineEngine }` from `@tractorbeam/sdk`. Both constructors accept a pipeline with inline handlers or `.toLayer(...)` results. TypeScript checks that every function and outbox has an implementation and tracks the services those handlers need. With an explicit worker, provide the engine to the declaration: `Analytics.layer.pipe(Layer.provide(LocalPipelineEngine.layerMemory(worker)))`. `LocalPipelineEngine.layerSql` additionally requires `SqlClient`. The engine acquires dependencies when building its layer. Service operations return `Effect<A, E, never>` or dependency-free streams.

With Node 26, run `pnpm install` and `pnpm --filter @tractorbeam/example-analytics dev` for an in-memory run. Run `pnpm --filter @tractorbeam/example-analytics dev analytics.db` twice to reopen a file. The [demo](examples/analytics/src/Demo.ts) resubmits the same input and prints the same analysis both times. Only the first run delivers the outbox changes.

Start with a fresh SQLite file. Reopen it with the same storage schema and a compatible plan. `LocalPipelineEngine` does not migrate stored state. Both stores accept plain data, byte arrays and bigints. They retain every version and poll for net differences.

Physical batches run outside the writer lock and SQL transactions. In-process and remote workers use the same procedures and [retry policy](packages/sdk/src/internal/dispatch.ts). An in-process worker takes a scheduled batch directly through Effect RPC. The assignment queue chooses batches at acquisition because only then does it know the available capacity. A started attempt counts even if the worker never replies: the handler may have performed an external effect. An exhausted call with no reply stays `Indeterminate` with no typed outcome.

The [query evaluator](packages/sdk/src/internal/evaluate.ts) records demand when it reaches a call and looks up its outcome. Filters and untaken branches can prevent calls. A missing success withholds the dependent row. Each new outcome can expose more demand downstream. `Fn.logicalCalls`, `Fn.physicalCalls` and `Fn.dependencies` expose execution history, including in-flight local work. Reading them creates no demand. The engine orders history readers after producers and rejects cycles.

Memory and SQLite recompute installed queries on each input and local execution transition. One transaction publishes the triggering fact (receipt and inputs or execution progress), call history, view rows and outbox changes. Unfinished calls in that history tell the engine what to resume.

The [execution history](packages/sdk/src/internal/execution.ts) keeps current logical status separate from physical calls. Each physical call records its ordered inputs by logical ID and attempt number. Once recorded, each reply is immutable. A suspension records what the worker requested. Separate dependency records associate those requests with child logical IDs, so resolving a child never rewrites the parent's reply.

### Follow one input through the interpreter

1. **Commit.** The [writer](packages/sdk/src/internal/localPipelineEngine.ts) assigns the input a position. Calls and deliveries inherit the position of the transition that exposed them. A duplicate input keeps its original stored receipt and position. With `wait: false`, the insert returns an evaluation after commit.
2. **Run.** Each local worker batch retries independently. Each outbox has one ordered consumer. A slow destination holds up later deliveries to that destination, while other destinations and workers continue. The engine owns these fibers for the lifetime of its layer.
3. **Publish.** Each reply goes back through the same writer. It commits the outcome together with downstream work so the wait for an insert cannot finish between stages. For both the default wait and `yield* evaluation`, the engine checks committed calls and deliveries through the receipt's position without maintaining separate work counters. A retrying delivery keeps the wait open. An exhausted delivery fails the wait with `Outbox.Undeliverable` as the cause. Finite queries join pending calls by logical ID. A private call has no input position until an installed query needs it.
4. **Reopen.** SQLite loads unfinished calls and unacknowledged deliveries on registration. It reuses durable answers and resumes calls with attempts left under the same logical IDs. Delivery retries keep the same ID and payload. Destinations must deduplicate because a successful write can lose its acknowledgment. An exhausted delivery still blocks the rest of its outbox after a restart.

Memory and SQLite keep every call in one queryable history, so finite queries, installed views and suspended parents all reuse the same result. The [recovery test](packages/sdk/test/LocalPipelineEngineSql.test.ts) reopens a named pipeline and removes one of two copies without repeating normalization or analysis.

## Run one pipeline in three placements

The [E2E runner](packages/sdk/test/e2e/Analytics.ts) feeds webhook deliveries into the [analytics example](examples/analytics/src/Analytics.ts). Replaying the first page adds nothing. Three failed traces share two classifications. Only the two slow traces produce embeddings. The runner prints each outbox delivery, then the materialized analyses, embeddings and classification attempts.

| From the workspace root | Where the handlers run |
| --- | --- |
| `pnpm --filter @tractorbeam/sdk local` | `LocalPipelineEngine.layerMemory(worker)` runs the example's handlers in process. |
| `pnpm --filter @tractorbeam/sdk customer` | A separate Node process runs [Slot.ts](packages/sdk/test/e2e/Slot.ts). The worker initiates every HTTP request and needs no listening port. |
| `pnpm --filter @tractorbeam/sdk managed` | The [host](packages/sdk/test/e2e/Host.ts) starts and stops the same HTTP worker in its own Effect scope. |

Both HTTP examples use one `Assignments.makeMemory(worker)` instance. Provide `queue.engine` to the pipeline and `queue.layer` to the control RPC server. The engine schedules function calls and outbox deliveries. The worker supplies the model Layer. The examples use loopback HTTP without authentication, in-memory state and a deterministic classifier. They simulate placement locally and do not deploy to a cloud.

## Placement stays in the engine

The engine forms a physical batch, reserves capacity and records the ordered mapping to logical calls before dispatch. An assignment names one physical attempt. Reuse its identity on a transport retry. Give a replacement assignment a fresh identity and reject stale completions. A worker needs the inputs and its own dependencies. It never needs the pending relation, the query plan or the optimization policy.

### A worker can only acquire work that fits the shared budget

The [in-memory assignment queue](packages/sdk/src/internal/assignments.ts) shares the [example quota](packages/sdk/test/scheduling.ts) across every function and worker slot using the same resource in one queue. Declare `[Resources]: [Inference]` on the implementation when its input has a numeric `tokens` field. Use `Inference.require({ tokens: "estimatedTokens" })` to rename it. A slot-only resource like `Resource.make("GPU")` needs no fields. Compute estimates upstream in a deterministic Fn. Only trusted engine layers run policy code. Direct snapshot dispatch rejects resource requirements because it has no shared admission queue.

```ts
import { Worker } from "@tractorbeam/sdk";
import * as Effect from "effect/Effect";

import * as Assignments from "./packages/sdk/src/internal/assignments.ts";
import { EmbeddingsLive, InferenceLive } from "./packages/sdk/test/scheduling.ts";

const worker = Worker.make(EmbeddingsLive);
const queue = yield * Assignments.makeMemory(worker).pipe(Effect.provide(InferenceLive));

// Serve Assignments.Control with queue.layer. Each connected Worker.run(worker)
// provides one slot. The engine submits work and gets one Result per input.
const results =
  yield *
  queue.run("EmbedTrace", [
    { text: "one", estimatedTokens: 1 },
    { text: "longer", estimatedTokens: 2 },
  ]);
```

### Resource identity belongs to the function requirement, policy to the deployment

`Resource.make(name, demand?)` declares an Effect service. `demand` is a `Schema.Struct` describing one logical input's demand, such as `Schema.Struct({ tokens: Schema.Finite })`. Omit it for a slot-only resource. A function implementation names its resources or maps input fields with `require`. A worker never acquires a resource inside `run`.

Supply `resource.layer(policy)` when constructing the queue. Functions that spend the same budget must reuse one resource declaration. They can map different input fields to the same demand schema. The queue rejects duplicate requirements on one function and separate declarations that claim the same name.

The queue projects and validates the demand for every input in a wave before it publishes any jobs. A policy receives only the demands in the proposed batch, the current time and a `read` function for the accounting tables. The queue checks capacity again at grant time and charges only the inputs it dispatches.

### The in-memory prototype queries the engine's accounting rows

Each resource provides three typed inputs to `Query.from`. `pending` contains one demand per queued logical input. `admitted` records each demand with its grant number and admission time in milliseconds. `active` contains only grants that still hold a slot. Redelivery adds a fresh grant. Completion removes its rows from `active` and preserves them in `admitted`.

```ts
const occupancy = Query.from(Inference.active).aggregate((a) => ({
  slots: count(distinct(a.grant)),
}));
const usage = Query.from(Inference.admitted)
  .groupBy((a) => ({ grant: a.grant, at: a.at }))
  .aggregate((a) => ({ tokens: sum(a.demand.tokens) }));

const cumulative = Query.from(usage).select((u) => ({
  grant: u.grant,
  spent: sum(u.tokens).over({ orderBy: u.grant }),
}));
```

`read` evaluates a plan against this resource's snapshot and caches it for the selection. It cannot dispatch a Fn. The [hosted policy design](DATABASE.md#resource-policies-as-query-plans) describes how a query could replace the callback.

The [examples](packages/sdk/test/scheduling.ts) count physical slots, replay token usage in grant order, prefer the least recently served tenant, lock documents and prefer recently requested prefixes. Fairness and cache warmth are soft preferences. A document lock lasts only as long as the grant. The prototype scans history; a production engine can maintain grouped results incrementally. The token balance still requires an ordered calculation in trusted policy code.

### The scheduler selects one batch per free slot

`Scheduler.select` receives the pending collection in queue order, an explicit `now` in milliseconds and `evaluate({ calls })`, which returns every resource's `Evaluation` for that batch combined by `Resource.combine`. `select` returns an Effect with one ordered, nonempty list of IDs or `undefined` to wait. IDs are local to the queue. Combine only distinct entries from one closed wave with equal batch keys, up to `maxSize`. The [HTTP test](packages/sdk/test/Assignments.test.ts) exercises the same contract as an in-process slot.

The scheduler compares alternatives. Each resource sees the typed demands of one batch, occupied slots, committed usage and the same clock observation. Evaluation spends nothing. FIFO packs adjacent compatible entries, halves oversized batches and keeps temporarily blocked batches intact. A single input above a permanent ceiling fails the submission with `Unschedulable`. Among eligible batches FIFO picks the highest total preference, breaking ties by queue order.

Only the engine can admit work. If another acquisition, completion or withdrawal changed the snapshot while selection or encoding suspended, it selects again. It checks hard constraints at commit time and records the claim and charges together before dispatch. A custom selector cannot override a capacity or eligibility veto.

For outside-TI, supply time as data. When a policy depends on time, emit `{ recheckAt }` with the next absolute timestamp. The engine waits for a queue change, lease expiry or the earliest future deadline it observed while evaluating candidates. A custom scheduler that returns `undefined` without evaluating any candidates relies on queue changes or lease expiry. Timers only request another observation. Shifting all input streams by one logical step, including clock observations, must shift derived selections by one step without changing them. Committed reservations enter the next step as facts.

Each grant occupies a slot and charges usage. Resuming after a reported suspension continues the same attempt. A worker renews every 10 seconds. The grant expires after 30 seconds without renewal or at the execution deadline, whichever comes first. Expiry leaves the result unknown. Even a graceful shutdown can follow an external side effect, so the engine never refunds an authorization. A retry requires remaining budget, fresh admission, a new physical ID and a new token. Repeating an identical completion report is free. An invalid count or codec returns `InvalidCompletion` without settling the claim. Withdrawal stops renewals. An active slot stays reserved until completion or expiry.

This experiment keeps all usage and receipts in process memory. It provides neither crash recovery nor exactly-once external effects. A custom eligibility policy can leave work queued indefinitely. Live batch windows and worker placement remain open questions.

### One assignment carries the right to report one physical call

`Worker.run(worker)` runs one outbound slot. Every deployment uses the same [control RPC group](packages/sdk/src/internal/workerProtocol.ts). `Acquire()` long-polls for a grant: an opaque token, a renewal interval, a tag, a JSON payload and optional trace context. The worker resolves the tag in its own [procedures](packages/sdk/src/internal/procedure.ts) and decodes the payload with the procedure's schema before invoking it. Unknown tags and malformed inputs fail the slot without reporting a function result.

The token identifies the current grant. The [physical call ID](packages/sdk/src/Execution.ts) identifies the invocation. Effect RPC owns request IDs and headers for each hop. A transport retry preserves the physical ID. Only the engine can authorize another invocation with a new physical ID, including a retry of an outbox write. The engine should capture the parent span (`traceId`, `spanId` and `sampled`) at dispatch and send it as `parent`. The worker restores that parent around invocation so the handler follows the originating trace even when a different connection polls for work.

The slot repeats one Effect, like Effect's `PersistedQueue.take` with a handler. It never buffers claims. While the invocation runs, `Renew({ token })` extends the claim. Losing renewal interrupts the local wait. A remote request may still finish, so the engine must check ownership again on `Complete`. A stale assignment frees the slot to acquire another. Transport errors surface to the caller. Shutdown stops renewal and leaves recovery to engine expiry.

Both paths use a flat Effect RPC client. The outbound worker uses `RpcTest.makeClient` to connect to its local handlers without wire serialization. A hosted forwarder uses `RpcClient.make` with the endpoint’s HTTP transport. Configure a tracer on the receiving HTTP server: Effect skips inbound trace extraction with its default no-export tracer. The [tests](packages/sdk/test/WorkerRpc.test.ts) exercise both paths against in-process peers. With in-process workers, `LocalPipelineEngine` invokes procedures directly through RPC without distributed claims.

`Complete({ token, exit })` carries a JSON exit. The engine resolves the claim and decodes with `Rpc.exitSchema` from the original procedure. A successful RPC exit carries one `Result` per input in order. A single-input function can instead report `Suspended` with its child requests. A batch handler or outbox writer cannot suspend, even with one input. A declared failure of the whole handler produces a failure for each input. A rejected batch produces a failed RPC exit. The worker never reports transport errors, local interruptions or raw defects as completions.

`InvalidBatch` means the worker rejected the inputs before running the handler. `WrongResultCount` means the handler returned the wrong number of outputs. Both fail waiting queries and inserts with an engine error. The engine stops dispatching the affected calls for the rest of its lifetime. It preserves unfinished calls and suspended parents without recording a declared function failure.

Reopening the SQLite pipeline automatically resumes unfinished work under the retry policy of the registered implementation. A recorded start counts against each input’s retry budget even when the worker rejected the batch. Inputs with budget left wait for their retry delay. An input with no attempts left and no usable reply becomes `Indeterminate`.

[LocalPipelineEngine](packages/sdk/src/internal/localPipelineEngine.ts) preserves committed sibling outcomes. The [in-memory queue](packages/sdk/src/internal/assignments.ts) withdraws the entire submission on rejection because it cannot retain sibling results. It removes queued work and stops renewing or redelivering sibling claims. Active slots stay reserved until completion or expiry because withdrawal cannot stop a remote handler.
