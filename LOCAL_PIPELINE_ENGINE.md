# LocalPipelineEngine

[LocalPipelineEngine](packages/pipelines/src/internal/local/engine.ts) runs a pipeline in your process. Use it when the input history fits in memory and one writer can handle the pipeline. State lives in [SQLite](packages/pipelines/src/internal/storage/storage.ts), which evaluates queries over full snapshots. Neither the storage format nor the cost of recomputing a snapshot defines the [programming model](ENGINE.md).

## Run locally or reopen a file

Provide a SQLite `SqlClient` to `LocalPipelineEngine.layerSql`. On Node, use `SqliteClient.layer({ filename: ":memory:" })` for a fresh database that lasts until the connection closes. Use a file to reopen a named pipeline across runs. Keep one writer per file.

Import `{ LocalPipelineEngine }` from `@tractorbeam/pipelines`. `layerSql` accepts a pipeline with inline handlers or `.toLayer(...)` results. TypeScript checks that every function and outbox has an implementation and tracks the services those handlers need. With an explicit worker, provide the engine to the declaration: `Analytics.layer.pipe(Layer.provide(LocalPipelineEngine.layerSql(worker)))`. The engine acquires dependencies when building its layer. Service operations return `Effect<A, E, never>` or dependency-free streams.

With Node 26, run `pnpm install` and `pnpm --filter @tractorbeam/example-analytics dev` for an in-memory run. Run `pnpm --filter @tractorbeam/example-analytics dev analytics.db` twice to reopen a file. The [demo](examples/analytics/src/Demo.ts) resubmits the same input and prints the same analysis both times. Only the first run delivers the outbox changes.

Start with a fresh SQLite file. Reopen it with the same storage schema and a compatible plan. `LocalPipelineEngine` rejects incompatible table definitions without migrating or resetting them. Rows can hold plain data, byte arrays, bigints, dates and instances of schema classes. The database stores inputs, logical calls and attempts, and derives everything else.

Workers run handlers outside the writer lock and storage transactions. In-process and remote workers use the same procedures. The engine decides which inputs to retry. A started attempt counts even if the worker never replies: the handler may have performed an external effect. A logical call that exhausts its attempts without a reply stays `Indeterminate` with no typed outcome.

The SDK [derives a query](packages/pipelines/src/internal/registration/demand.ts) for each function call in a view or outbox, with one row for each use of the function. After each write, the engine creates a logical call for each key it hasn't recorded. [Compiled queries](packages/pipelines/src/internal/storage/query.ts) only look up recorded outcomes. Filters and unused fallbacks can prevent logical calls. A missing success withholds the dependent row. Each new outcome can expose more demand downstream. `Fn.logicalCalls`, `Fn.physicalCalls` and `Fn.dependencies` expose execution history, including in-flight local work. Reading them creates no demand. The engine orders history readers after producers and rejects cycles.

The engine schedules work, runs it, waits for it and stops logical calls that fail to dispatch. [Pipeline execution](packages/pipelines/src/internal/local/pipeline.ts) runs one pipeline's transitions: accept a batch, start a physical call with its lease and charges, settle it or stop a logical call. [Assignments](packages/pipelines/src/internal/local/assignments.ts) hold the leases, reports and charges that every pipeline shares. The engine never sees the execution history. It asks which attempts are ready, whether the inputs through a position still wait for work, and which error will keep that work from finishing.

Each of those operations lands as one transaction. It writes the triggering fact (inputs or execution progress), then the logical calls and deliveries that follow from it. The engine evaluates every view of the pipeline before it commits, and rolls back a write that leaves one impossible to compute. Logical calls without an outcome tell the engine what to resume.

The engine and its SQLite storage are one unit. The engine reads and writes [a pipeline's history](packages/pipelines/src/internal/storage/history.ts) through named operations, such as `listMissingLogicalCalls`, `listReadyAttempts` and `createPhysicalCall`. Each is a short hand-written SQL statement. `listMissingLogicalCalls` is the anti-join that drives computation: it returns the uses that have no logical call yet. Only the queries that people write [compile to SQL](packages/pipelines/src/internal/storage/views.ts). The [scheduler](packages/pipelines/src/internal/scheduling/scheduler.ts) chooses a batch from the ready rows, and TypeScript [decides](packages/pipelines/src/internal/execution/logicalCall.ts) whether to retry, stop or give up.

Once an operation lands, the engine wakes waiters and free slots. Each free slot asks the database again for everything that can start, so there is no separate queue to keep in step. A stopped logical call stores its reason, so every wait that needs it fails with the same text, and reopening clears it. Stored rows have no order, so SQLite numbers logical calls and batch members as it adds them. A logical call that can retry stores the end of its delay, and reopening starts that delay again.

Each inbox has its own table. System tables start with `tb_`. Each pipeline shares these tables across its functions and outboxes:

| Table | One row for each |
| --- | --- |
| `tb_logicalCalls/<pipeline>` | Logical call or delivery, with its input, its outcome or next start time, and why the engine stopped it, if it did |
| `tb_members/<pipeline>` | Member of a batch sent to a worker, with the worker's reply to it |
| `tb_requests/<pipeline>` | Child that a suspended logical call asked for |
| `tb_functions/<pipeline>` | Function and outbox that the pipeline declares |

Every pipeline shares `tb_physicalCalls`, `tb_leases`, `tb_reports` and a `tb_charges/<resource>` table for each resource. `tb_physicalCalls` has one row for each batch sent to a worker, in the order the engine started them, with its pipeline, function, status, times and why it was rejected, if it was. A batch holds its resources while its status is `Running`. Leases and charges name their physical call instead of repeating it.

A member records what the worker replied, and nothing rewrites it later. A logical call records its outcome once no attempt can follow: `Succeeded`, `Failed` or `Indeterminate`. The outcome is stored, so a new retry policy can't revive a logical call that already failed. Without an outcome, a logical call is `Queued` before its first attempt, `Running` or `Suspended` like its last one, `Retrying` after one that failed or lost its reply, and `Stopped` until the pipeline reopens if the engine can't dispatch it. The view `tb_logicalCallStatus/<pipeline>` derives this. A parent that loses a child becomes `Indeterminate`, while its last attempt still shows that it suspended.

`Fn.logicalCalls` and `Fn.physicalCalls` read `tb_logicalCallHistory/<pipeline>` and `tb_physicalCallHistory/<pipeline>`, two views over the same tables. Filter any of these views by `functionId` to inspect one function or outbox.

```sql
SELECT id, event FROM "AgentAnalytics/inbox/Deliveries";
SELECT input, status FROM "tb_logicalCallStatus/AgentAnalytics" WHERE functionId = 'AnalyzeTrace';
SELECT logicalCallId, attempt, status, result FROM "tb_members/AgentAnalytics";
SELECT physicalCallId, status FROM "tb_physicalCallHistory/AgentAnalytics" WHERE functionId = 'AnalyzeTrace';
SELECT input ->> '$.changes' FROM "tb_logicalCalls/AgentAnalytics" WHERE functionId = 'Investigations';
SELECT name, sql FROM sqlite_master WHERE type = 'view';
```

Each top-level field of an inbox or charge has its own column. SQLite stores strings as text, numbers as reals and booleans as 0 or 1. Structured values and mixed types use canonical JSON. SQLite ignores the case of column names, so generated ones write each capital as `^` and its small letter: `traceId` is stored as `trace^id`. An unkeyed inbox counts identical events separately. A keyed inbox stores only the first record for each key, even across overlapping inserts. Each of its rows holds its key and the position of its insert, so a repeat finds the insert that first accepted it.

Each view, outbox query and use of a function becomes a SQLite view named `tb_view_<n>`. A one-off query runs as a `SELECT`. No table holds a view's rows. SQLite expands a view wherever a statement reads it and limits how many tables one statement can read, which a Durable Object sets to 100. The engine therefore evaluates each view in its own statement, binds the rows to the statements that read it and keeps them in memory until a table the view reads changes. SQLite formats numbers in memo keys, so opening a file with a SQLite version that prints decimals differently can make functions run again.

A connection can fail after the database commits. [The storage](packages/pipelines/src/internal/storage/transaction.ts) resolves this below the engine: each transaction records its ID, and after a lost reply it looks the ID up and reports whether the transaction landed. If the lookup fails too, it refuses further writes until it reopens.

An outbox stores no copy of what it delivered. The engine adds up the changes in its recorded deliveries, compares the total with the query's current rows and records the difference as the next delivery. The cost of that sum grows with the outbox's history.

A delivery is a logical call to its outbox, stored in the same shape and with the same [lifecycle](packages/pipelines/src/internal/execution/logicalCall.ts) as a function call. Only functions can suspend to request children, so only functions create requests. An outbox needs only its oldest unacknowledged delivery, so later ones stay queued. The retry budget belongs to the logical call. `settle` decides what follows from each reply, and `again` gives the logical call a time to retry if the budget allows. Without one, the reply decides its outcome. Reopening the pipeline runs `again` for the logical calls still waiting, under the current retry policy. Each [physical call](packages/pipelines/src/internal/execution/physicalCall.ts) records a member for each of its ordered inputs, with the logical call ID and attempt number. For a delivery, the logical call ID is the delivery ID. Once recorded, each reply is immutable. A suspension records what the worker requested. Separate request rows link it to its child logical calls, so resolving a child never rewrites the parent's reply.

### Follow one input through the interpreter

1. **Commit.** The [registered pipeline](packages/pipelines/src/internal/local/pipeline.ts) assigns new records a shared position under the engine’s [writer lock](packages/pipelines/src/internal/local/engine.ts). Each row keeps that position, and the next insert takes the one after the highest. An empty insert takes none, and waits through the last one. If every record is a duplicate, the wait covers the latest of their positions. Logical calls inherit the position of the transition that exposed them. When one reply answers logical calls from several inputs, that is the earliest of their positions. A wait also asks the database which logical calls the installed queries would use over only the inputs through its position, and covers those and the ones they wait for. An insert therefore waits for a shared logical call even when a later one requested it first, unless one of those queries fails over the earlier inputs alone. With `wait: false`, the insert returns an evaluation after commit.
2. **Run.** The engine admits ready logical calls and the first unacknowledged delivery from each outbox. A slow destination holds up later deliveries to that destination, while other destinations and workers continue. A mixed batch can retry its failed inputs without repeating its successes.
3. **Publish.** Each reply goes back through the same writer. It commits the outcome together with downstream work so the wait for an insert cannot finish between stages. For both the default wait and `yield* evaluation`, the engine checks committed logical calls through the insert's position without maintaining separate work counters. The same commit records any delivery, and no wait covers writing it to the destination. Finite queries join pending logical calls by ID. A logical call that a finite query made first has no input position, so only that check covers it.
4. **Reopen.** SQLite loads unfinished logical calls and unacknowledged deliveries on registration. It reuses durable answers and resumes logical calls with attempts left under the same IDs. Delivery retries keep the same ID and payload. Destinations must deduplicate because a successful write can lose its acknowledgment. An exhausted delivery still blocks the rest of its outbox after a restart.

The database keeps every logical and physical call in one queryable history, so finite queries, installed views and suspended parents all reuse the same result. The [recovery test](packages/pipelines/test/LocalPipelineEngineSql.test.ts) reopens a named pipeline and removes one of two copies without repeating normalization or analysis.

## Run one pipeline in three placements

The [E2E runner](packages/pipelines/test/e2e/Analytics.ts) feeds webhook deliveries into the [analytics example](examples/analytics/src/Analytics.ts). Replaying the first page adds nothing. Three failed traces share two classifications. Only the two slow traces produce embeddings. The runner prints each outbox delivery, then the materialized analyses, embeddings and classification attempts.

| From the workspace root | Where the handlers run |
| --- | --- |
| `pnpm --filter @tractorbeam/pipelines local` | `LocalPipelineEngine.layerSql(worker)` runs the example's handlers in process. |
| `pnpm --filter @tractorbeam/pipelines customer` | A separate Node process runs [Slot.ts](packages/pipelines/test/e2e/Slot.ts). The worker initiates every HTTP request and needs no listening port. |
| `pnpm --filter @tractorbeam/pipelines managed` | The [host](packages/pipelines/test/e2e/Host.ts) starts and stops the same HTTP worker in its own Effect scope. |

In both HTTP examples, [LocalPipelineEngine](packages/pipelines/src/internal/local/engine.ts) handles worker requests to acquire work, renew leases and report results. The worker supplies the model Layer. The examples use loopback HTTP without authentication, in-memory state and a deterministic classifier.

## Placement stays in the engine

The [scheduler](packages/pipelines/src/internal/scheduling/scheduler.ts) proposes a batch from [the logical calls and deliveries that can start](packages/pipelines/src/internal/local/engine.ts), longest ready first. Logical calls to one function in one pipeline can share a batch even when different inserts needed them. The engine rechecks eligibility and [resource budgets](packages/pipelines/src/internal/scheduling/scheduler.ts) under the writer lock. It reserves capacity and records the ordered mapping to logical calls before dispatch. A transport retry keeps the physical call ID. A new physical call gets a fresh ID. A worker needs the inputs and its own dependencies. It never needs the pending relation, the query plan or the optimization policy.

### A worker can only acquire work that fits the shared budget

Pipelines registered with the same engine share its [resource limits](packages/pipelines/test/scheduling.ts). The engine owns one writer and 16 direct slots. A free slot requests a batch, commits its start and charges together, then invokes the local handler or HTTP endpoint outside the writer. It retains the running physical call until it settles the reply. Outbound workers request batches through the same [scheduler](packages/pipelines/src/internal/scheduling/scheduler.ts). An outbound start also records a [lease](packages/pipelines/src/internal/local/assignments.ts) so the engine can look up the running physical call even after a restart.

### Resource identity belongs to the function requirement, policy to the deployment

`Resource.make(name, { request })` declares a shared budget. `request` is a `Schema.Struct` describing one logical input's request, such as `Schema.Struct({ tokens: Schema.Finite })`. Use `Resource.make(name)` for a slot-only resource. A function implementation declares `resources: [Inference]` or projects a request with `resources: (row) => [Inference.request({ tokens: row.estimatedTokens })]`. The pipeline lists the same declaration under `resources`, so its history has a place in storage whether or not a function still uses it. Planning and scheduling evaluate the same expressions on decoded inputs. A worker never acquires a resource inside `run`.

Supply `resource.layer(...policies)` to the local engine and register all participating pipelines with it. The engine owns the budget; the layer supplies its policy. Functions can map different input fields to the same request schema. Setup rejects duplicate requirements on one function and a layer built from another declaration with the same name.

The engine projects and validates the request of each input when a free slot looks for work, and stops a logical call whose request is invalid. It checks capacity again at admission and charges only the inputs it dispatches.

For a pipeline reading `R.physicalCalls`, match the charges to that pipeline's physical calls and ordered members. Each start has one row with `physicalCallId`, `functionId`, `startedAt`, `status`, `members` and `usage`. Each member pairs its `logicalCallId` and `attempt` number with the original `request`. The accepted reply supplies an independent array of typed amounts. `R.usage` exposes those amounts as `{ physicalCallId, functionId, sequence, amount }`. A lost reply leaves the charges intact and the array empty, not a measurement of zero.

### Policies query the engine's accounting rows

Each policy sees the shared budget across pipelines. `batch` and `queued` contain one `{ request }` per proposed and queued input respectively. `clock` holds one observation of `now` in milliseconds. `physicalCalls` contains one `{ sequence, physicalCallId, startedAt, members: [{ request }] }` per start. `running` contains just the calls that still hold a slot. Completion removes a call from `running` but preserves it in `physicalCalls`. A retry adds a new physical call.

```ts
const concurrency = Resource.policy(({ running }) => {
  const occupancy = Query.from(running).aggregate(() => ({ slots: Query.count() }));
  return Query.from(occupancy).select((r) => ({ eligible: Query.lt(r.slots, 8) }));
});
```

The [built-in policies](packages/pipelines/src/internal/scheduling/policy.ts) use the same query operators. A concurrency limit counts physical calls directly. A token bucket needs the sum of the requests in each call's `members`, even for calls that never return usage.

### The scheduler selects one batch per free slot

`Scheduler.select` receives the pending collection in queue order, an explicit `now` in milliseconds and `evaluate({ attempts })`, an Effect that combines the resource decisions for a candidate. `select` returns an Effect with one ordered, nonempty list of IDs or `undefined` to wait. IDs refer to one selection snapshot. Combine only distinct entries with equal batch keys, up to `maxSize`. The [HTTP test](packages/pipelines/test/Assignments.test.ts) exercises the same contract as an in-process slot.

Evaluation spends nothing. FIFO packs adjacent compatible entries, halves oversized batches and keeps temporarily blocked batches intact. When a free slot finds a single input above a permanent ceiling, the engine stops that logical call as unschedulable, and every wait that needs it fails. The other inputs still run. Among eligible batches FIFO compares scores in declaration order, highest first, breaking ties by queue order.

Only the engine can admit work. Selection and encoding can suspend, so the writer rechecks membership, attempt, replay readiness and resource constraints before committing the start. A custom selector cannot override a capacity or eligibility veto.

For outside-TI, supply time as data. A policy emits `readyAt` as an absolute timestamp. The latest bound for a candidate becomes its `recheckAt`. The engine waits for a queue change, lease expiry or the earliest future deadline across candidates. A custom scheduler that returns `undefined` without evaluating any candidates relies on queue changes or lease expiry. Timers only request another observation. Shifting all input streams by one logical step, including clock observations, must shift derived selections by one step without changing them. Committed reservations enter the next step as facts.

Each physical call occupies a slot and charges the requested amounts. Resuming after a reported suspension continues the same logical attempt with a new physical ID. Even a graceful shutdown can follow an external side effect, so the engine never refunds a start.

On open, the engine loads [charges, outbound leases and reports](packages/pipelines/src/internal/storage/assignments.ts) before admitting work. A lease holds capacity even when its pipeline hasn't registered. The worker can renew it while waiting for registration. If the lease expires first, the engine releases the slot and reconciles the interrupted attempt when the pipeline opens. Local and direct HTTP physical calls lose their reply channel on restart, so the engine releases their slots immediately. No restart refunds capacity already spent or guarantees exactly-once external effects.

### A lease gives an outbound worker the right to report one physical call

`Worker.run(worker)` runs one outbound slot. Every deployment uses the same [control RPC group](packages/pipelines/src/internal/worker/protocol.ts). `Acquire()` long-polls for a grant: an opaque token, a renewal interval, a tag, a JSON payload and optional trace context. The worker resolves the tag in its own [procedures](packages/pipelines/src/internal/worker/worker.ts) and decodes the payload with the procedure's schema before invoking it. Unknown tags and malformed inputs fail the slot without reporting a function result.

The [lease](packages/pipelines/src/internal/local/assignments.ts) gives the token holder authority to report the result. The [physical call ID](packages/pipelines/src/Execution.ts) identifies the authorized run, not the right to report it. Effect RPC owns request IDs and headers for each hop. Resending a report keeps the same token and physical call ID. Retrying an outbox write starts a new physical call for the same delivery.

Each outbound slot holds one lease. The worker sends `Renew({ token })` every 10 seconds. The lease expires after 30 seconds without renewal or at the execution deadline, whichever comes first. The worker makes up to three attempts to renew or report a result after a transport failure, using the same token. Losing renewal interrupts the local wait. The remote operation may still finish.

In-process and outbound workers use `RpcTest.makeClient` to connect to their handlers without wire serialization. For direct HTTP push, the engine uses `RpcClient.make` with the endpoint’s HTTP transport. Configure a tracer on the receiving HTTP server: Effect skips inbound trace extraction with its default no-export tracer. The [tests](packages/pipelines/test/WorkerRpc.test.ts) exercise both paths against in-process peers.

`Complete({ token, exit })` carries a JSON exit. The engine checks the lease, decodes with the original procedure's `Rpc.exitSchema`, then rechecks the lease under the writer. A malformed exit or wrong member count returns `InvalidCompletion` and leaves the lease live. A valid report commits its receipt, lease removal, outcome and derived changes together. If the acknowledgement gets lost, an identical report succeeds without another write. A conflicting or expired report returns `StaleAssignment`.

A successful RPC exit carries `{ replies, usage }`, with one `Result` per input in order and the amounts that the handler recorded. A single-input function can instead report `Suspended` with its child requests. A batch handler or outbox writer cannot suspend, even with one input. A declared failure of the whole handler produces a failure for each input. A handler defect produces `{ defect: true, usage }`. The worker logs the defect and takes more work, but never sends its details, which could be private. An engine in the same process reports the defect itself. A rejected batch produces a failed RPC exit. The worker never reports transport errors or local interruptions as completions.

`InvalidBatch` means the worker rejected the inputs before running the handler. `WrongResultCount` means the handler returned the wrong number of outputs. Both fail waiting queries and inserts with an engine error. So does a handler defect. The engine records the physical call as `Rejected` and the affected logical calls or delivery as `Stopped`, both with the reason, and doesn't dispatch them again in its lifetime. Suspended parents stay `Suspended`, and waits on them fail with the child's error. The engine rejects a well-formed answer the same way when an installed query cannot be evaluated with it, such as when a calculation overflows. If storage can't record a stop or an in-process or direct HTTP reply, the engine itself stops and every wait fails. An outbound report that storage can't record leaves its lease live.

Reopening the pipeline resumes `Stopped` and other unfinished work under the retry policy of the registered declaration. A recorded start counts against each input’s retry budget even when the worker rejected the batch. Inputs with budget left wait for their retry delay. An input with no attempts left becomes `Failed` if its last attempt declared a failure, or `Indeterminate` if it had no reply.

[LocalPipelineEngine](packages/pipelines/src/internal/local/engine.ts) commits each physical reply independently. A rejected batch cannot discard a sibling's committed result or consume another execution attempt before restart.
