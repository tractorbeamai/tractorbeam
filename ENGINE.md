# Engine contract

`Pipeline.make` declares a named Effect service. Building its layer registers the logical plan with `PipelineEngine`. The engine plans the graph, schedules work, dispatches it to workers and commits results. Only workers invoke user handlers.

```ts
const program = Effect.gen(function* () {
  const analytics = yield* AgentAnalytics;
  yield* analytics.send(Deliveries, delivery.id, [delivery]);
  return yield* analytics.query(
    FailedTraces.select((t) => ({ traceId: t.id, duration: t.durationMs })),
  );
});
```

The pipeline name identifies both the service and its state within an engine. Use distinct names for independent pipelines. Rebuilding a layer against the same persistent storage reopens the named pipeline.

`Query` describes a relation. Its Effect schema describes the logical row type. Each engine decides how to lower that schema and whether to serialize any part of the graph. A remote adapter might transmit a compiled plan or a registered identifier. The in-process interpreter can use the original objects.

`pipeline.logicalPlan` exposes the [logical plan](packages/sdk/src/Pipeline.ts) the engine receives at registration. A planner can inspect inboxes, function schemas and memo keys, execution relations, views and outboxes without building a worker. Each procedure name identifies one function or outbox. Each relation name identifies one inbox, view or generated execution relation. `Pipeline.make` rejects duplicates within either namespace.

`Fn.Logical` describes a function without its worker implementation. The engine uses its error schema to reconstruct typed failures when reading call history.

Each query describes its operations through `from`, `steps` and `select`. `query.schema` describes one output row after projection and narrowing. `Schema.toRepresentation(Schema.toCodecIso(query.schema))` exposes structural fields and tags while keeping a number parsed from text numeric. Keep the codec to check narrowed cases and reconstruct native values. The [schema properties](packages/sdk/test/LogicalPlan.test.ts) exercise these guarantees.

TODO: At the DataFusion boundary, lower `SchemaRepresentation` directly to Arrow. Choose layouts for DateTime, bigint and bytes. Preserve struct presence separately from nullable fields so an unmatched join, `None` and `Some(Success(null))` stay distinct. Reject ambiguous tags and unsupported shapes with their field paths. Query predicates can narrow the possible cases beyond what the layout alone expresses.

`send` acknowledges a committed input. A snapshot with pending calls is valid even if inference takes twenty minutes. `snapshot` reads an installed result and `subscribe` follows its changes. Neither waits for inference. `receipt.await` waits for outstanding work through that input, including downstream calls and deliveries it unlocks. Later sends cannot extend the receipt's input range.

Building a query does no work. Registering a view or outbox requests continuous maintenance, even without a subscriber. Running `pipeline.query(plan)` captures finite inbox inputs and waits for rows. `{ wait: false }` starts the same work and returns a handle. A finite query settles upstream calls before consuming their aggregates, while a continuous view can publish intermediate aggregates. A new projection can dispatch expensive functions across the entire history. Its result stays private, but installed views and outboxes can observe the execution facts. Inside a private transaction, `tx.collect` and `tx.first` read the tables they are given, including staged writes, and never dispatch workers.

## Run one pipeline in three placements

The [E2E runner](packages/e2e/src/Analytics.ts) feeds webhook deliveries into the [analytics example](examples/analytics/Analytics.ts). Replaying the first page adds nothing. Three failed traces share two classifications. Only the two slow traces produce embeddings. The runner prints each outbox delivery, then the materialized analyses, embeddings and classification attempts.

| From the workspace root | Where the handlers run |
| --- | --- |
| `pnpm --filter @tractorbeam/e2e local` | `layerMemory(worker)` runs the example's handlers in process. |
| `pnpm --filter @tractorbeam/e2e customer` | A separate Node process runs [Slot.ts](packages/e2e/src/Slot.ts). The worker initiates every HTTP request and needs no listening port. |
| `pnpm --filter @tractorbeam/e2e managed` | The [host](packages/e2e/src/Host.ts) starts and stops the same HTTP worker in its own Effect scope. |

Both HTTP examples use one `Assignments.makeMemory(worker.rpcs)` instance. Provide `queue.engine` to the pipeline and `queue.layer` to the control RPC server. The engine schedules function calls and outbox deliveries. The worker supplies the model Layer. The examples use loopback HTTP without authentication, in-memory state and a deterministic classifier. They simulate placement locally and do not deploy to a cloud.

## What every engine owes a pipeline

The programming model describes relations. Incremental maintenance is an execution strategy. For a fixed plan, the same input facts and recorded function outcomes must produce the same rows, including duplicates, regardless of batch size, storage layout or evaluation strategy. A snapshot has no implicit order.

- **Input:** An inbox emits a `Stream<A>`. `send(inbox, id, rows)` accepts a batch of immutable facts together. Retrying the same batch ID within a pipeline and inbox must not add copies. Distinct batches can contain identical facts. The ID identifies the batch, not a business entity.
- **Execution:** Share active demand by function and key. Keep the result for every consumer. Preserve durable observations for the engine's stated lifetime. Only a `recomputable` implementation may be rerun in place of a retained result. Neither handler placement nor batch composition may change the answer.
- **Observation:** A snapshot pairs rows with an opaque position. Resuming from it yields batches of `Insert` and `Remove`, one per occurrence. Applying a frame to the preceding snapshot must give the snapshot at its frontier. Frames can combine commits but cannot split a replacement. Reject unavailable positions with `InvalidFrontier`.
- **Delivery:** An outbox requests change batches. A retry must preserve the delivery ID and payload. Consumers that need every occurrence should query immutable events with explicit identities rather than infer history from net changes.

CDC belongs to the connector. For example, [@tractorbeam/connect-github](packages/connect-github/src/GitHub.ts) selects the latest event **before** filtering deletes. Filtering first would resurrect the previous issue. A different connector might order by source revision instead of arrival offset. Neither requires an inbox mutation API.

```ts
const current = Query.from(Events)
  .latestBy(
    (event) => event.id,
    (event) => event.at,
  )
  .where((event) => eq(event.deleted, false))
  .select((event) => ({ value: event.value }));
```

Both engines run [PipelineEngineTest.suite](packages/engine-test/src/PipelineEngineTest.ts) and [PipelineEngineTest.properties](packages/engine-test/src/internal/properties.ts). The suite checks concrete scenarios. The property tests compare generated queries with SQLite and restart persistent engines midway through a run.

The shared suite appends a draft, a replacement, a late revision and a deletion. The event history contains four rows. The current relation ends empty. Both engines send the replacement as one removal and one insertion in the same delivery.

## Four boundaries keep the programming model portable

| Boundary | Owns | Example |
| --- | --- | --- |
| Programming model | The logical DAG, schemas, identities and duplicate semantics. A pipeline names even unused declarations. | [Pipeline](packages/sdk/src/Pipeline.ts), [Query](packages/sdk/src/Query.ts), [Fn](packages/sdk/src/Fn.ts), views, inboxes and outboxes |
| Engine contract | Register a plan. Provide `Pipeline.Service` for `send`, `query`, `snapshot` and `subscribe`. Preserve the semantics below across physical plans. | [PipelineEngine](packages/sdk/src/PipelineEngine.ts) and its [schema checks](packages/engine/test/PipelineEngine.test.ts) |
| Engine implementation | Pick a physical plan, discover demand, admit and dispatch calls, recover progress and publish results. Each backend chooses its own services. | The [snapshot interpreter](packages/engine/src/internal/snapshotEngine.ts) orders views, [schedules](packages/sdk/src/Scheduler.ts) each wave of misses and [dispatches](packages/engine/src/internal/dispatch.ts) through Effect RPC. |
| Physical substrate | Evaluate and store the selected plan. The substrate needs no knowledge of functions, retries or workers. | The local interpreter uses TypeScript and [SQL](packages/engine-sql/src/internal/sqlDatabase.ts). The production target uses #3355 circuits, traces and SlateDB. |

Like Effect Workflow, the SDK distinguishes the backend service from the operations an application performs on one running instance. `register` is the handoff. A hosted adapter can delegate the whole plan to a remote service. A local adapter can drive execution from `send`. Both can implement `PipelineEngine` without implementing a shared database API.

For example, a local engine can discover missing keys by scanning a snapshot. Tractorbeam can lower the same demand and outcome relations to incremental distinct, anti-join and join operators. Only the engine assigns meaning to those relations. The Rust circuit maintains their changes without calling a worker or making a scheduling decision.

Public modules correspond to user concepts. Import `{ Pipeline, PipelineEngine }` from `@tractorbeam/sdk` or `* as PipelineEngine` from `@tractorbeam/sdk/PipelineEngine`. As in `effect/workflow`, each public concept has a module alongside the namespace index. Implementation details stay under `internal/`, which the packages do not export. `Resource`, `Scheduler` and `WorkerProtocol`, the contract between an engine and its workers, follow the same import conventions and remain experimental.

## Engines trade recovery and latency for simplicity

| Engine | Evaluation | Lifetime and costs |
| --- | --- | --- |
| `layerMemory(pipeline)` | Full snapshots, in-process worker | Tests and examples. No SQL client. Closing the layer loses all state, including receipts. |
| `SqlPipelineEngine.layer(pipeline)` | Same evaluator with Effect SQL | A file-backed SQLite client can reopen a named pipeline. Stores full versions and polls for changes. One writer. |
| Tractorbeam (design target) | Incremental DBSP on SlateDB | Maintain affected rows and distribute work. Requires persistent traces, claim coordination, recovery and compaction. |

Import `layerMemory` from `@tractorbeam/engine` or `SqlPipelineEngine` from `@tractorbeam/engine-sql`. Both accept a pipeline with inline handlers or `.toLayer(...)` results. TypeScript checks that every function and outbox has an implementation and tracks the services those handlers need. With an explicit worker, provide the engine to the declaration: `Analytics.layer.pipe(Layer.provide(layerMemory(worker)))`. `SqlPipelineEngine.layer` additionally requires `SqlClient`. Engines acquire dependencies when building their layers. Service operations return `Effect<A, E, never>` or dependency-free streams.

With Node 26, run `pnpm install` and `pnpm demo` for an in-memory database. Run `pnpm demo analytics.db` twice to reopen a file. The [demo](examples/analytics/Demo.ts) prints the same analysis both times. Only the first run sends the delivery.

Use a fresh SQLite file for this draft. The snapshot stores accept plain data, byte arrays and bigints. They retain every version and poll for net differences.

Use one writer per pipeline. The snapshot engine assumes compatible plans and does not detect or migrate incompatible changes. For incompatible plans or SQLite files keyed by deployment revision, migrate explicitly or start with a fresh file.

Physical batches run outside the writer lock and SQL transactions. In-process and remote workers use the same procedures and [retry policy](packages/engine/src/internal/dispatch.ts). An in-process worker takes a scheduled batch directly through Effect RPC. The assignment queue chooses batches at acquisition because only then does it know the available capacity. A started attempt counts even if the worker never replies: the handler may have performed an external effect. An exhausted call with no reply stays `indeterminate` with no typed outcome.

The [snapshot evaluator](packages/engine/src/internal/evaluate.ts) records demand when it reaches a call and looks up its outcome. Filters and untaken branches can prevent calls. A missing success withholds the dependent row. Each new outcome can expose more demand downstream. `Fn.logicalCalls`, `Fn.physicalCalls`, `Fn.attempts` and `Fn.dependencies` expose execution history, including in-flight local work. Reading them creates no demand. The engine orders history readers after producers and rejects cycles.

Memory and SQLite recompute installed queries on each input and local execution transition. One transaction publishes the triggering fact (receipt and inputs or execution progress), demand, retained outcome references, history, view rows and outbox changes. Splitting execution storage would require coordinating those writes across stores. Keep that decision open until another engine needs it.

### Follow one input through the reference engine

1. **Commit.** The [writer](packages/engine/src/internal/snapshotEngine.ts) assigns the input a position. Calls and deliveries inherit the position of the transition that exposed them. A duplicate input keeps its original receipt and position.
2. **Run.** Each local worker batch retries independently. Each outbox has one ordered consumer. A slow destination holds up later deliveries to that destination, while other destinations and workers continue. The engine owns these fibers for the lifetime of its layer.
3. **Publish.** Each reply goes back through the same writer. It registers downstream work before marking the parent complete, so a receipt cannot finish between two stages. Finite queries join pending calls by logical ID. A private call has no input position until an installed query needs it. Effect `Deferred`s wake waiters; the committed records determine what work exists.
4. **Reopen.** SQLite loads unfinished calls and unacknowledged deliveries on registration. It reuses durable answers and resumes calls with attempts left under the same logical IDs. Delivery retries keep the same ID and payload. Destinations must deduplicate because a successful write can lose its acknowledgment.

## Architectural invariants

- Reuse ordinary queries as TypeScript values with `Query.from(query)`. Register a view to promise continuous maintenance and passive reads by name. Like function memoization, this is a logical commitment: a view determines which results stay observable, while a memo key determines which calls can share an answer. The engine chooses physical arrangements independently of both. An outbox may share a view's storage but never publishes a readable name.
- The SDK describes relations. Tractorbeam Database will analyze them as DataFusion logical plans and lower supported operators to incremental circuits. Z-sets, indexes and SlateDB belong to that implementation. Other engines can evaluate snapshots. Reject unsupported plans rather than silently changing semantics.
- Workers run arbitrary customer computations as Fns. Effect services and Layers supply implementations, Schema describes values, and RPC transports work. Resource checks happen before dispatch. The engine owns accounting and conditionally commits admission outside the circuit.
- A memo key defines interchangeability within a function. A logical UUID identifies one call across retries. A physical UUID identifies one authorized invocation. Each logical attempt can span multiple physical invocations if the handler suspends. A batch of three inputs followed by a retry of one input produces three logical calls, two physical calls and four attempts.
- Record committed execution facts in append-only relations. Derive current state with ordinary queries. Keep hypothetical batches and scores ephemeral. Feed clock observations in as data and delay committed execution feedback by a logical step.

### Execution history outlives derived state

| Immutable facts | Derived relations |
| --- | --- |
| Inbox envelopes, call creation and retirement | Current demand and live calls |
| Physical calls, ordered membership, grants, renewals and completions | Pending work, unexpired grants, occupancy and consumption |
| Terminal outcomes, retirements and invalidations | Authorized reusable memo entries |
| Outbox obligations and delivery receipts | Outstanding deliveries |

Completion frees a slot without refunding the grant. Retirement ends in-flight sharing; `memo: false` keeps the historical outcome out of future reuse. Removing the last input cannot retract a committed delivery. Scope history to the authorized pipeline and connections. Compact only past supported recovery and query horizons, retaining sufficient checkpoints. Payload retention can be shorter than metadata retention.

These are production requirements. The local snapshot examples replace current state directly and do not implement a durable execution journal.

## Tractorbeam's DBSP operators must commute with delay

[DBSP §2.2.1, Definition 2.6](https://www.vldb.org/pvldb/vol16/p1601-budiu.pdf#page=3) imposes time invariance (TI): “DBSP only uses TI operators.” For a circuit operator `S`, require `S(delay(inputs)) = delay(S(inputs))`. Prepend one zero step to **all** input streams together. The output must gain exactly one leading zero step, with every subsequent row and signed weight unchanged. Delay moves a record without rewriting its fields. An operator that stamps rows with its current step fails this test. An operator that copies an input timestamp can pass it.

Tractorbeam also requires **snapshot equivalence** for ordinary queries. For a fixed plan, equal snapshots of all declared and compiler-supplied input relations must produce equal result Z-sets. TI alone permits memory: a one-step delay is TI but can return different previous values for identical current inputs. A snapshot query must also respect TI at startup. If it produces a row on empty input, supply an explicit initialization input rather than synthesizing a row on step zero.

The test applies to the compiled circuit. Workers, clocks, networks and delivery attempts live outside it. When their observations affect a query, persist those facts as inputs. Replay reads the recorded facts. Calling a model again is a new observation, even with the same prompt.

### How each abstraction crosses the boundary

| Abstraction | Circuit inputs and obligations |
| --- | --- |
| [Pipeline](packages/sdk/src/Pipeline.ts), [View](packages/sdk/src/View.ts), [Query](packages/sdk/src/Query.ts) | Fix the plan and literals at deployment. A view names a query. `latestBy` needs an explicit total order within each group, including ties. Worker completion order cannot break a tie. |
| [Inbox](packages/sdk/src/Inbox.ts), [Connection](packages/sdk/src/Connection.ts) | Ingress records bytes, scoped identity and receipt offset. Bind credentials and clients outside the circuit. The [GitHub fetch](packages/connect-github/src/GitHub.ts#L62) records a separate observation; a webhook cannot reconstruct what the API returned later. |
| [Fn.call](packages/sdk/src/Fn.ts), [Execution](packages/sdk/src/Execution.ts) | Compile demand and join the recorded outcome. Pending, failure and success depend on input facts. Never invoke `run`, consult a process cache or allocate a fresh ID while evaluating a query. |
| [Scheduler](packages/sdk/src/Scheduler.ts), [Resource](packages/sdk/src/Resource.ts) | Keep effectful selection outside. A relational policy needs explicit capacity, ordered consumption and clock inputs. Delay the clock stream too. Commit accepted claims and reservations before dispatch. |
| [Outbox](packages/sdk/src/Outbox.ts) | Commit delivery obligations at a defined boundary. Use immutable occurrence inputs when every event matters; a net frame can omit canceled changes. |

For each lowering, test both laws independently. Shift the recorded inputs together and compare every output step. Then compare the integrated output with a fresh evaluation at each snapshot, including after a retraction. A fresh evaluation must never dispatch work.

## Production deployments need additional guarantees

These requirements cover durable ingress, distributed execution and recovery across process and deployment boundaries. The memory layer makes no restart guarantee. The SQL example demonstrates single-writer recovery only.

1. **Transactional commits.** Persist an accepted [webhook envelope](packages/sdk/src/Inbox.ts#L15) and its scoped deduplication identity before acknowledging receipt. For a pull, commit the page with the cursor that advances past it. Separately, commit the consumer checkpoint and corresponding [outbox deliveries](packages/sdk/src/Outbox.ts#L9) together. Otherwise a crash can lose an acknowledged input or advance past an undelivered change. No transaction spans a worker's network call.

2. **Stable identities.** Allocate a UUIDv4 per logical call and another per physical invocation. Preserve logical IDs across retries and regrouping, in input order. Retiring a call ends its identity even if its memo key returns. [GitHub's refresh input](packages/connect-github/src/GitHub.ts#L57) distinguishes edits to one issue by delivery ID. [The local scheduler's array positions](packages/sdk/src/Scheduler.ts#L12) cannot identify work across restarts. Keep optional result reuse separate from delivery identity.

3. **Atomic work claims.** Recheck eligibility and reserve work and shared capacity together. Reject stale completions after reassignment. Two [concurrent selections](packages/engine/test/Assignments.test.ts) can each observe the last [available slot](packages/sdk/src/Resource.ts). Only one may acquire it. A lease cannot prevent a stale worker from contacting a destination, so the adapter still needs destination-side deduplication or fencing.

4. **Durable execution records.** Persist terminal [function outcomes](packages/sdk/src/Fn.ts#L68) independently of atomic publication. If one physical batch fails, let other valid claims renew and complete. Recovery must reuse completed durable calls without exposing partial query results or outbox changes. A [GitHub fetch](packages/connect-github/src/GitHub.ts#L62) can return different data on replay. Keep typed failures distinct from missing work.

   Retain attempts, outcomes, pending deliveries and receipts through recovery and deployment cutover. A lost acknowledgment leaves an uncertain delivery to retry under the same ID. Retracting the originating row cannot erase that obligation. Define retention against supported replay points before compacting history.

5. **Logical time and progress.** Resume across restarts without gaps or double counting. A frame can span commits but must preserve duplicates and never expose half of [a committed update](packages/engine-test/src/PipelineEngineTest.ts). To preserve every event boundary, store each occurrence as a distinct row. [GitHub's latestBy](packages/connect-github/src/GitHub.ts#L73) orders notifications by receipt offset, independently of worker completion order or provider revision.

6. **Safe feedback.** Let committed claims, results and receipts affect subsequent scheduling decisions. A [reservation](packages/engine/src/Assignments.ts) can consume the last slot. Retracting the selected row must not undo the reservation. Likewise a successful receipt can remove outstanding demand without deleting the receipt. Require a logical delay across execution feedback, even if ordinary queries reach a fixed point within one step.

7. **Isolation and authorization.** Scope reads, claims, writes and result reuse to authorized pipeline and connection identities. Check access at execution as well as plan construction. Two [named connections](packages/sdk/src/Connection.ts) can share a client type without sharing inbox bytes or cached responses. The [worker layer](packages/sdk/src/Worker.ts) checks dependencies at compile time; it cannot authorize a runtime request.

## Where the contracts belong

`PipelineEngine.register` returns `Pipeline.Service`. A plan the deployment cannot serve, such as a function without a worker procedure or a view with a missing or cyclic input, is a defect. Each engine owns planning, admission, isolation, recovery and its storage and wire formats.

Engines can implement the typed service directly or use [PipelineEngine.makeUnsafe](packages/sdk/src/PipelineEngine.ts) like the [snapshot engine](packages/engine/src/internal/snapshotEngine.ts). The adapter checks inbox rows before dispatch and decodes collected rows, snapshots and change frames against the requested schema. The `Encoded` contract uses `Schema.toType`: a number parsed from text reaches the backend as a number. The backend still receives the logical plan and queries. It must return the right rows for the requested pipeline and frontier, which schema checks alone cannot establish.

A [worker](packages/sdk/src/Worker.ts) exposes an Effect `RpcGroup` and its handler layer. Pass the implemented pipeline directly to host all its procedures. Use `Worker.make(EmbedTrace.toLayer(...))` to host just the embedding function. A queue must only assign procedures its connected workers can execute. Implementations annotate their RPC with physical requirements so a planner can read them without building clients or resolving secrets.

For outbound execution, `Worker.run(Analytics)` requires the handlers' dependencies and `Worker.Client`. [WorkerHttp.layer](packages/sdk/src/WorkerHttp.ts) supplies that typed control client using Fetch and JSON. To supply a different Effect RPC transport, provide its protocol to `Worker.Client.layer`.

```ts
const Live = Layer.merge(ModelLive, WorkerHttp.layer({ url }));
const slot = Worker.run(Analytics).pipe(Effect.provide(Live));
```

For push execution, acquire `yield* WorkerHttp.toHttpEffect(Analytics)` for an Effect server or `yield* WorkerHttp.toWebHandler(Analytics)` for a Web Request handler. Keep the enclosing scope open while serving requests. The host must authenticate callers before forwarding requests. The endpoint executes physical calls; the forwarding slot owns renewal and completion.

## Placement stays in the engine

The engine forms a physical batch, reserves capacity and records the ordered mapping to logical calls before dispatch. An assignment names one physical attempt. Reuse its identity on a transport retry. Give a replacement assignment a fresh identity and reject stale completions. A worker needs the inputs and its own dependencies. It never needs the pending relation, the query plan or the optimization policy.

### A worker can only acquire work that fits the shared budget

The [in-memory assignment engine](packages/engine/src/Assignments.ts) shares the [example quota](examples/scheduling/Scheduling.ts) across every function and worker slot using the same resource in one queue. Declare `resources: [Inference]` on the implementation when its input has a numeric `tokens` field. Use `Inference.require({ tokens: "estimatedTokens" })` to rename it. A slot-only resource like `Resource.make("GPU")` needs no fields. Compute estimates upstream in a recomputable Fn. Only trusted engine layers run policy code. Direct snapshot dispatch rejects resource requirements because it has no shared admission queue.

```ts
import * as Assignments from "@tractorbeam/engine/Assignments";
import { Worker } from "@tractorbeam/sdk";
import * as Effect from "effect/Effect";

import { EmbeddingsLive, InferenceLive } from "./examples/scheduling/Scheduling.ts";

const worker = Worker.make(EmbeddingsLive);
const queue = yield * Assignments.makeMemory(worker.rpcs).pipe(Effect.provide(InferenceLive));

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

`resource.layer(policy)` provides the policy as a Layer. The deployment provides it explicitly; a resource has no inline policy and no `Live`. Today a policy is a trusted callback, `({ demands, now, read }) => Evaluation`, as the [prototype section](#the-in-memory-prototype-queries-the-engines-accounting-rows) describes.

The target contract replaces the callback with a query plan. The deployment constructs the plan once from symbolic inputs, and a hosted engine receives the plan and never executes the customer's builder. The builder receives `{ call, pending, active, admitted, clock }` scoped to the resource. `call` projects the proposed physical call to one demand per logical input, preserving duplicates. It has no durable candidate ID. `clock` contains one row with `now` in milliseconds. All inputs describe the same observation. A policy may use pure relational operators; evaluating it must never dispatch a Fn or spend capacity.

### One policy answers one question about one physical call

Return exactly one row per evaluation, even when the policy reads an empty history. `status` is required. A query can omit `preference` and `recheckAt`; the engine treats missing columns as zero and null respectively.

| Status | Meaning | Scheduler action |
| --- | --- | --- |
| `ready` | The grouping fits this resource now. | Add its finite preference to the score, with higher scores first. |
| `waiting` | A change in observed facts could make this grouping fit. | Leave it queued. A future `recheckAt` requests another observation at that absolute time. |
| `impossible` | This grouping cannot fit under the deployed policy, regardless of time or other calls. | Split an unissued batch. Reject an impossible singleton as `Unschedulable`. |

Only `ready` contributes preference. Only `waiting` contributes a wakeup. Null or elapsed deadlines add no timer. A plan returning no rows, multiple rows, an unknown status or malformed values is an engine configuration error. Surface the error without issuing a grant. Never interpret a missing row as permission, a permanent rejection of the input or an indefinite wait.

`Resource.all` and requirements across resources use the same rule: any `impossible` wins; otherwise any `waiting` wins with the earliest future wakeup; otherwise return `ready` with summed preference. FIFO breaks ties. A waiting policy cannot hide a permanent veto. An expired timer cannot grant permission. The engine rechecks all hard constraints and commits the grant and charges together.

For example, with one slot left, two independently evaluated batches can both be `ready`. Only one may commit. The second must observe the first grant before it can proceed. A batch too large for the bucket is `impossible` even when every slot is occupied; a batch that fits a full bucket but exceeds its current balance is `waiting`.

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

`over` computes an ascending prefix through the current row. `partitionBy` starts a separate prefix for each key. Use a unique numeric order within each partition. The window orders the calculation, not the output rows. A timestamp alone cannot distinguish simultaneous grants.

`join`, `leftJoin` and `crossJoin` expose `{ left, right }` to preserve both schemas. A left join makes each right column nullable. `semiJoin` and `antiJoin` keep only the left columns and never multiply a left row by its number of matches.

The same queries work on ordinary pipeline rows. Group keys become output columns alongside the metrics. With no input, grouped queries produce no rows. A global aggregate produces one row: counts return zero and numeric aggregates return null. `count()` counts rows. `count(column)` skips nulls. `count(distinct(column))` deduplicates only that aggregate's non-null inputs. `.distinct()` deduplicates whole projected rows.

The prototype still runs trusted callbacks with `{ read, demands, now }` per evaluation. `read` evaluates a plan against this resource's snapshot and caches it for the selection. It cannot dispatch a Fn. The query-valued Layer and single-row validation above are the target contract.

The [examples](examples/scheduling/Scheduling.ts) count physical slots, replay token usage in grant order, prefer the least recently served tenant, lock documents and prefer recently requested prefixes. Fairness and cache warmth are soft preferences. A document lock lasts only as long as the grant. The prototype scans history; a production engine can maintain grouped results incrementally. The token balance still requires an ordered calculation in trusted policy code.

### Lowering a parameterized policy

Treat one physical call's demands as a scoped relation with one row per logical input. Preserve duplicate values and include an explicit position when order matters. The plan can join this input with maintained accounting relations. Keep the input private to evaluation. Only admission writes a grant.

DataFusion 55 binds [scalar placeholders](https://docs.rs/datafusion-expr/55.0.0/datafusion_expr/logical_plan/enum.LogicalPlan.html#method.with_param_values) to values. A [table scan](https://docs.rs/datafusion-expr/55.0.0/datafusion_expr/logical_plan/enum.LogicalPlan.html#variant.TableScan) gives the lowerer a named, typed input independent of batch length. TODO: lower that scan to a local input port. Compare evaluating one call at a time with batching alternatives under a private grouping key. Isolate each call's aggregates and windows, including global aggregates over empty filtered inputs. Never partition shared history by the grouping key.

### The scheduler selects one batch per free slot

`Scheduler.select` receives the pending collection in queue order, an explicit `now` in milliseconds and `evaluate({ calls })`, which returns every resource's `Evaluation` for that batch combined by `Resource.combine`. `select` returns an Effect with one ordered, nonempty list of IDs or `undefined` to wait. IDs are local to the queue. Combine only distinct entries from one closed wave with equal batch keys, up to `maxSize`. The [HTTP test](packages/engine/test/Assignments.test.ts) exercises the same contract as an in-process slot.

The scheduler compares alternatives. Each resource sees the typed demands of one batch, occupied slots, committed usage and the same clock observation. Evaluation spends nothing. FIFO packs adjacent compatible entries, halves oversized batches and keeps temporarily blocked batches intact. A single input above a permanent ceiling fails the submission with `Unschedulable`. Among eligible batches FIFO picks the highest total preference, breaking ties by queue order.

Only the engine can admit work. If another acquisition, completion or withdrawal changed the snapshot while selection or encoding suspended, it selects again. It checks hard constraints at commit time and records the claim and charges together before dispatch. A custom selector cannot override a capacity or eligibility veto.

For outside-TI, supply time as data. When a policy depends on time, emit `{ recheckAt }` with the next absolute timestamp. The engine waits for a queue change, lease expiry or the earliest future deadline it observed while evaluating candidates. A custom scheduler that returns `undefined` without evaluating any candidates relies on queue changes or lease expiry. Timers only request another observation. Shifting all input streams by one logical step, including clock observations, must shift derived selections by one step without changing them. Committed reservations enter the next step as facts.

Each grant occupies a slot and charges usage. Resuming after a reported suspension continues the same attempt. A worker renews every 10 seconds. The grant expires after 30 seconds without renewal or at the execution deadline, whichever comes first. Expiry leaves the result unknown. Even a graceful shutdown can follow an external side effect, so the engine never refunds an authorization. A retry requires remaining budget, fresh admission, a new physical ID and a new token. Repeating an identical completion report is free. An invalid count or codec returns `InvalidCompletion` without settling the claim. Withdrawal stops renewals. An active slot stays reserved until completion or expiry.

This experiment keeps all usage and receipts in process memory. It provides neither crash recovery nor exactly-once external effects. A custom eligibility policy can leave work queued indefinitely. Live batch windows and worker placement remain open questions.

### One assignment carries the right to report one physical call

`Worker.run(worker)` runs one outbound slot. Every deployment uses the same [control RPC group](packages/sdk/src/WorkerProtocol.ts). `Acquire()` long-polls for a grant: an opaque token, a renewal interval, a tag, a JSON payload and optional trace context. The worker resolves the tag in its own [procedures](packages/sdk/src/internal/procedure.ts) and decodes the payload with the procedure's schema before invoking it. Unknown tags and malformed inputs fail the slot without reporting a function result.

The token identifies the current grant. The [physical call ID](packages/sdk/src/Execution.ts) identifies the invocation. Effect RPC owns request IDs and headers for each hop. A delivery retry preserves the physical ID. Only the engine can authorize an execution retry with a new physical ID. The engine should capture the parent span (`traceId`, `spanId` and `sampled`) at dispatch and send it as `parent`. The worker restores that parent around invocation so the handler follows the originating trace even when a different connection polls for work.

The slot repeats one Effect, like Effect's `PersistedQueue.take` with a handler. It never buffers claims. While the invocation runs, `Renew({ token })` extends the claim. Losing renewal interrupts the local wait. A remote request may still finish, so the engine must check ownership again on `Complete`. A stale assignment frees the slot to acquire another. Transport errors surface to the caller. Shutdown stops renewal and leaves recovery to engine expiry.

Both paths use a flat Effect RPC client. The outbound worker uses `RpcTest.makeClient` to connect to its local handlers without wire serialization. A hosted forwarder uses `RpcClient.make` with the endpoint’s HTTP transport. Configure a tracer on the receiving HTTP server: Effect skips inbound trace extraction with its default no-export tracer. The [tests](packages/sdk/test/WorkerRpc.test.ts) exercise both paths against in-process peers. The snapshot engines invoke local procedures directly through RPC and need no distributed claims.

`Complete({ token, exit })` carries a JSON exit. The engine resolves the claim and decodes with `Rpc.exitSchema` from the original procedure. A successful RPC exit carries one `Result` per input in order. A declared failure of the whole handler produces a failure for each input. A rejected batch produces a failed RPC exit. The worker never reports transport errors, local interruptions or raw defects as completions.

`InvalidBatch` means the worker rejected the inputs before running the handler. `WrongResultCount` means the handler returned the wrong number of outputs. Both are protocol errors. Surface the reason to the waiting caller as an engine error. Do not split or automatically retry the batch, or record a declared function failure for its inputs.

The [snapshot engine](packages/engine/src/internal/snapshotEngine.ts) preserves committed sibling outcomes. The [in-memory queue](packages/engine/src/Assignments.ts) withdraws the entire submission on rejection because it cannot retain sibling results. It removes queued work and stops renewing or redelivering sibling claims. Active slots stay reserved until completion or expiry because withdrawal cannot stop a remote handler.

TODO: Authenticate deployment binding and persist claims, reservations and completion receipts before acknowledgement. Fence stale tokens even after a restart. Sign hosted push requests over the serialized HTTP body and verify before decoding. Test lost replies across restarts and bound renewal and completion deadlines against the remaining grant lifetime.

TODO: Verify assignment identity and authorization independently of RPC request IDs. Effect Cluster's persisted reply keys are a useful reference, but entity sharding would constrain placement before the scheduler compares available workers.

## Tractorbeam's database owns the operator graph and storage

Only the [Tractorbeam adapter](packages/engine/src/internal/tractorbeam/zSet.ts) interprets signed weights. Consolidate equal rows before emitting changes. A weight of −2 becomes two removals. The snapshot interpreter instead matches individual rows by value. Both strategies must preserve the same observable duplicates.

Keep [Constellation #3355](https://github.com/tractorbeamai/constellation/pull/3355)'s `crates/database` as the execution substrate. The SDK boundary can change without replacing the Rust graph, circuit, Z-sets or SlateDB store. These are integration targets, not guarantees the branch already implements.

- Lower symbolic queries into `algebra/operator.rs`. Let `circuit.rs` maintain traces and compute signed steps over `zset.rs`. Never run a TypeScript handler inside a retriable `commit.rs` transaction.
- `subscriptions.rs` shares output streams. `store/refreshes.rs` can publish two refreshes at the same as-of commit. A snapshot's resume token must bind the stream and refresh position, not just the branch head. Resume strictly after that position or fail if history has expired.
- Keep `transaction.rs` and `store/mod.rs` responsible for validation, ordering and SlateDB recovery. The progress that must commit with an obligation is the outbox consumer's own checkpoint. The underlying view can refresh independently if its changes remain replayable until consumed.
- Retire #3355's Actions, `CallAction`, dedicated call discovery and branch-shared result cache. Tractorbeam owns the schemas, lifetime and access policy for ordinary outcome and receipt tables. Authorize reuse before grouping consumers. Equal input values alone do not grant access to another connection's results.

## Fn maps values to values and preserves multiplicity

Within an authorized pipeline, [Fn](packages/sdk/src/Fn.ts) prefixes the memo key with the function ID. The default key includes the whole input and, for curated functions, the function tag and static configuration. For example, a detector's template text and input paths participate in the key before a worker renders a transcript. An explicit `key` replaces this default: `"input"` selects the whole input, `["model", "text"]` selects those top-level fields in order, and `[]` makes every input interchangeable. These explicit choices allow reuse across prompt edits.

Equal keys share one logical call, including work in flight. The scheduler can choose any representative input. Different functions never share a call or outcome. `batch.key` selects compatible inputs independently of logical identity. Neither projection runs user code.

Compose durable work in the query. In `Analyze.call(Render.call(row))`, the engine sees both functions and waits for a successful render before requesting analysis. A worker can run arbitrary TypeScript in `Render`, and `Analyze` can key on the resulting string. A helper called inside a handler shares that handler's retry and recovery boundary.

Three copies of a trace produce one demanded key and, on success, three copies of its analysis. To request three independent observations, include a distinct sample or event ID in each key. Include a prompt or model identifier in `key` when a change should invalidate reuse.

The compiler takes `Distinct` over the integrated input keys across all uses of the function. The result joins directly to the original weighted rows. For one use of a function with non-null string inputs, the relational model is:

```sql
CREATE VIEW failed AS
SELECT id, messages AS k FROM traces WHERE status = 'failed';

CREATE VIEW demand AS SELECT DISTINCT k FROM failed;

CREATE VIEW candidates AS
SELECT k FROM demand d
WHERE NOT EXISTS (SELECT 1 FROM outcomes o WHERE o.k = d.k)
  AND NOT EXISTS (SELECT 1 FROM active_claims c WHERE c.k = d.k);

CREATE VIEW analyzed AS
SELECT f.id, o.category, o.severity
FROM failed f JOIN outcomes o USING (k)
WHERE o.status = 'success';
```

`outcomes` contains at most one current terminal result per key. Both success and terminal failure suppress dispatch. `analyzed` projects only successes. Workers record attempts separately. A physical call may batch several computations, and a retry can regroup them.

### Execution determines what must survive a restart

`execution: "durable"` is the default. Preserve committed observations, including typed failures, because another read or model invocation may produce a different answer. Durability does not guarantee exactly one external invocation before commit.

`execution: "recomputable"` promises that every representative of a key produces the same value or typed failure under the fixed implementation. Repeating it must be safe. Decoding immutable bytes qualifies. Fetching current GitHub state, reading a clock or sending a notification does not. This promise comes from the author; TypeScript cannot verify it.

The engine may discard execution progress and reconstruct results from retained inputs. The snapshot interpreter shares recomputable results within one evaluation and omits them from stored call records. It still stores published relations and outbox obligations. The [recovery test](packages/engine-sql/test/SqlPipelineEngine.test.ts) reopens a named pipeline and appends a deletion event. The query removes one of two copies, repeats normalization and reuses the durable analysis.

### Memo controls reuse after demand ends

`memo` applies equally to default and custom keys. With `memo: true` (the default), the engine reuses an outcome when demand returns. For recomputable implementations it can reconstruct the same outcome instead. With `memo: false`, it shares work only for the current lifetime of the key. Disabling memo does not make an external observation safe to recompute.

At weight 3 → 2, retract one output copy and keep the outcome. At zero, the join removes all output. For `memo: false`, retire the current outcome and invalidate any active claim in a transaction that verifies demand is still absent. Preserve historical records for recovery. If demand returns before retirement commits, the same execution can continue. A fresh execution gets a new ID. Accept a completion only for the current execution and attempt, even if the same key is demanded again.

- TODO: Warn at deployment when an implementation changes without a corresponding key change.
- `batch` groups independent computations for transport. A handler that ranks an item against its batch peers changes the question when a retry regroups the batch. Model a meaningful cohort as one explicit input. Output length alone cannot establish independence.

### Query exposes the plan; TypeScript owns control flow

Use `Query` for work the engine should optimize before execution. A query can expose a filter, a join and a function call even when the engine cannot predict how many rows will reach the call. A function body stays opaque to the planner.

Use ordinary TypeScript for control flow inside a function. For `if (invoice.confidence < 0.8)`, the worker decides whether to request a review once it has the invoice. The engine can share, batch and schedule the calls it sees at runtime. It cannot plan both branches or reliably price the whole computation in advance. We accept that tradeoff to keep one declarative language: don't add symbolic control flow to handlers or try to compile arbitrary TypeScript into `Query`.

### Call functions directly from replayable handlers

Use `Render.call(row.document)` in a query and `yield* Render(document)` in a single-input handler. Both use the same `Fn.make` declaration, memo key and scheduler. Register each function in the pipeline once. The handler needs no client or separate child list. Ordinary helpers run on the worker without creating logical calls. Batch handlers can serve as leaves; the engine can regroup their inputs between invocations.

```ts
const Extract = Fn.make("Extract", {
  input: Schema.String,
  output: Schema.String,
  run: Effect.fn("Extract")(function* (document: string) {
    const pages = yield* Render(document);
    const lines = yield* Fn.all(pages.map(OCR));
    return lines.join("\n");
  }),
});
```

`Fn.all` lets each branch discover missing calls independently and returns results in input order. Ordinary concurrent `Effect.all` can interrupt siblings on the first suspension. The worker uses Effect's `Workflow.suspend` and `Workflow.intoResult` and releases its slot when it reports missing inputs. Tractorbeam owns the dependency graph. It doesn't implement `WorkflowEngine` or inherit parent interruption, durable clocks or deferreds.

Each physical invocation returns an Effect `Result` or suspends with a list of child calls. `Query.from(Extract.dependencies)` shows which invocation requested each child. The engine pins the logical call ID selected by the child's memo policy. Two requests with different inputs can share that ID. On replay the worker receives the result paired with each input the parent requested.

The engine decides readiness from execution history alone. A result from the latest suspension makes the parent runnable. Earlier results, including typed failures, stay available without repeatedly waking it. An indeterminate child leaves the parent indeterminate. The engine encodes child results only when dispatching the parent.

`Query.from(Extract.attempts)` shows the attempt number the engine authorized for each physical invocation. Suspension leaves the attempt open, so replay continues immediately on the same number. A retry advances the number and applies backoff, even when the parent already has child results.

The engine may restart the handler from the beginning as child results arrive. **Authors must keep the code between calls deterministic.** Given the same input and recorded child outcomes, the handler must request the same work and produce the same result. The SDK does not enforce this contract.

For example, passing `Date.now()` to a child on each replay can create a fresh memo key every time. The parent may never finish and each replay may incur another inference charge. Pass the timestamp as input instead. Avoid randomness, mutable process state and direct I/O in replayable code: they can change branches, repeat side effects and make results and costs unpredictable.

## An outbox records history before scheduling

For [Investigations](examples/analytics/Analytics.ts#L88), the connector selects changes to publish. In a single transaction, compare the consumer checkpoint with the expected predecessor, insert each obligation with its immutable signed payload, and advance the checkpoint. A crash before commit replays the frame. A crash after commit finds the advanced checkpoint. An empty frame can still advance progress. A retraction in a later frame is a new fact and cannot delete the original obligation.

```sql
CREATE VIEW outstanding AS
SELECT d.* FROM deliveries d
WHERE NOT EXISTS (SELECT 1 FROM receipts r WHERE r.id = d.id);

CREATE VIEW ready_deliveries AS
SELECT d.* FROM outstanding d
WHERE NOT EXISTS (SELECT 1 FROM outstanding prior
                  WHERE prior.lane = d.lane AND prior.seq < d.seq)
  AND NOT EXISTS (SELECT 1 FROM delivery_claims c WHERE c.id = d.id);
```

This example uses one ordered lane per partition, with unique sequence numbers per lane. `TopK(1)` per lane can select the head. Exclude claimed or delayed heads **after** selecting the oldest outstanding obligation. Otherwise a retry lets later changes overtake it. An unordered connector can omit the head selection. Never split a multi-key transaction into independent lanes unless the connector allows it.

## Feedback crosses a commit

The runtime selects a batch. In a short transaction it rechecks authorization, live demand or outstanding identity, eligibility, and capacity, then writes claims and reservations. Use authoritative transactional reads here: an eventual view alone can be stale. After commit, workers run outside the transaction. Another transaction checks the attempt token, releases reservations and writes the outcome or receipt. Retryable failures record an attempt and next eligible time without writing a terminal result. The next circuit step sees these writes. There is no recursive `Fix` around external work.

## Three operations at the database boundary

The snapshot interpreter maps queries to relation identifiers. Every stored relation is a `Table`: an identifier and the schema whose JSON codec stores its rows. Each function's calls and each outbox's deliveries get their own table, typed by that function's or query's schemas. Its [storage adapter](packages/engine/src/SnapshotStorage.ts) builds `commit`, `snapshot` and `subscribe` from reads of immutable versions and atomic publication of complete relations. SQL wraps the entire commit in a transaction. Memory and SQL share query evaluation, scheduling and dispatch.

A #3355 engine should implement `PipelineEngine` directly, lower queries to operators and let the database maintain them. Extend Rust only for a guarantee that needs the database's transaction or publication boundary and makes sense without Tractorbeam. Paths starting with `src/` or `tests/` below are relative to `crates/database` in that branch.

### Conditional commits can use the existing transaction model

`Database.transaction` supplies one `Transaction` for the eligibility check and both inserts. `Eligible` combines live demand, unclaimed identity and available capacity. The [claim example](packages/engine/test/PipelineEngine.test.ts) checks the exact pair: separate matches for the call and slot cannot authorize a claim.

```ts
const claim = Effect.fn("claim")(function* (callId: string, slotId: string, attemptId: string) {
  const tx = yield* Database.Transaction;
  const eligible = yield* tx.first(
    Query.from(Eligible)
      .where((e) => and(eq(e.callId, callId), eq(e.slotId, slotId)))
      .select((e) => ({ callId: e.callId })),
    [Eligible],
  );
  if (Option.isNone(eligible)) return yield* Effect.fail({ _tag: "Ineligible" as const });
  yield* Claims.insert({ callId, attemptId });
  yield* Reservations.insert({ slotId, attemptId });
  return attemptId;
}, Database.transaction);
```

Start with the existing local Effect binding. `packages/database/src/database.ts:96–125,604–633` supplies `Transaction` inside `Connection.commit`. The adapter can query the guard and insert both rows there. The Node binding (`crates/database-node/src/database.rs:1460–1479`) runs a local callback; only trusted adapter code belongs in it. The binding exposes keyed row operations, so arbitrary signed Z-set writes still need a mapping. If a remote deployment needs one round trip, expose the same guarded mutation as one generic database request. Keep `eligible`, claims and reservations in the compiled Tractorbeam graph.

`Connection::commit` (`src/commit.rs:31–53`) accepts a Rust transaction body. `Transaction::query` (`src/output_type.rs:1163–1177`) records reads and `Transaction::write` (`src/table.rs:790–796`) stages Z-sets. `src/transaction.rs:375–395` validates ranges, including insertions into a previously empty range. A blind append skips validation. `tests/workflows/constraints.rs:352–374` exercises two writers observing the same missing key. The adapter still needs to bind the operator and table references, reject eventual state in guards and enforce the principal's write permissions.

`Ineligible` means no positive witness. `SerializationError` means another commit invalidated the reads: reconsider at a fresh snapshot. Dispatch only after the transaction succeeds. Resolve an uncertain response by checking the stable identity before attempting more work. Never retry external effects inside a transaction.

### Snapshot and subscribe maintain state

`snapshot(view)` returns rows and an opaque frontier from one read. `subscribe(view, after)` returns net deltas. `src/sessions.rs:170–185` sums changes; `src/client.rs:303–344` can reconstruct the difference between two results. The reopen case in `tests/workflows/storage.rs:342–378` expects one combined delta across many commits. Use this for mirrors and candidate discovery.

The live `ReadPoint` tracks commit and refresh time (`src/sessions.rs:87–93`), while `Subscription::offset` exposes only a commit and reconnect sets `refreshed: None` (`src/client.rs:82–86,151–164`). An eventual view can refresh twice at one commit. Round-trip the full read position, scoped to the query, branch, revision and authorized reader. Return `InvalidFrontier` if it cannot be reconstructed. A mirror can explicitly reconcile against a fresh snapshot.

### Record occurrences before they can cancel

For an insertion followed by a retraction between polls, a net subscription correctly returns zero. For event delivery, write two immutable rows with different IDs and positions, each carrying its signed payload. Both remain visible in a snapshot. The subscription wakes the consumer; ordered reads from retained rows drive recovery. Advance a per-partition checkpoint only through a contiguous published prefix and commit the obligations with it. Retain rows until every required consumer has advanced. Session pins expire (`src/sessions.rs:38–46`); they are not durable consumer acknowledgments.

This works when Tractorbeam controls the original write. For every transition of an arbitrary derived view, a downstream consumer cannot reconstruct canceled changes. TODO: verify an authorized per-commit reader for strong views (`src/store/log.rs:155–181` stores their deltas). For eventual views, investigate capture at refresh publication or require an explicit upstream event relation. Never promise a transition per input commit if the circuit itself coalesces those inputs.

## Backend conformance cases

Run the same cases against each backend. The sketch's [connector tests](packages/sdk/test/Connectors.test.ts) exercise local handlers only.

- Crash before and after each commit. Redeliver an input and resume a snapshot subscription at the boundary. Observe one accepted occurrence and no missing or duplicated output.
- Race two claims on the final slot. Expire the winner, reassign it, then deliver the old completion. Only the current owner may advance state.
- Lose a destination acknowledgment, append a deletion event, then deploy a new graph. Recover the original delivery with its original identity and payload. A retry may reach the destination twice.
- Replay an edit and a distinct edit of the same issue. Reuse the first recorded result only within its authorized scope. Revoke access between selection and dispatch and verify the engine denies the stale request.
