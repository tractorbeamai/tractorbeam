# Programming model and engine contract

Two traces with the same message can share one classification. If both match the query, the result contains **two rows**. In an inbox keyed by trace ID, resending either trace adds **no rows**. A worker can still invoke the model twice if it loses the first reply. The contract distinguishes input occurrences, logical calls and physical work.

This document defines what a pipeline can observe on any engine that accepts its plan. Reject unsupported plans rather than silently changing their meaning. When engines disagree, use these rules to judge the result.

| Question | Authority |
| --- | --- |
| What must stay the same across engines? | [Portable guarantees](#what-every-engine-owes-a-pipeline) below. |
| What survives a restart in this checkout? | With persistent storage, [LocalPipelineEngine](LOCAL_PIPELINE_ENGINE.md) recovers pipeline history, resource charges, live outbound leases and completion receipts. |

## A pipeline declares the work

`Pipeline.make` declares a named Effect service. Building its layer registers the logical plan with `PipelineEngine`. The engine plans the graph, schedules work, dispatches it to workers and commits results. Only workers invoke user handlers.

```ts
const program = Effect.gen(function* () {
  const analytics = yield* AgentAnalytics;
  yield* analytics.evaluate(Deliveries.insert([delivery]));
  return yield* analytics.evaluate(
    FailedTraces.select((t) => ({ traceId: t.id, duration: t.durationMs })),
  );
});
```

The pipeline name identifies both the service and its state within an engine. Use distinct names for independent pipelines. Each deployment must state how long it retains that state and which failures it survives. A committed input need not survive the loss of an in-memory database.

A deployment is a concrete engine and its storage. The `Resource.make` name identifies one resource within that scope. A pipeline lists the resources that its functions use or its queries read, and all pipelines that list one compete for the same capacity. Two pipelines using the same model account share its request window even when they use different functions or workers. Sharing a resource grants no access to another pipeline's inputs, memoized answers or execution history. Reusing the same policy on two differently named resources creates independent budgets. An identical name in another deployment also has independent capacity.

`Query` describes a relation. Its Effect schema describes the logical row type. Each engine decides how to lower that schema and whether to serialize any part of the graph. A remote adapter might transmit a compiled plan or a registered identifier. The in-process interpreter can use the original objects.

`Pipeline.make` closes over the [logical plan](packages/pipelines/src/internal/registration/pipeline.ts) the engine receives at registration. A planner can inspect inboxes, function schemas and memo keys, execution relations, views and outboxes without building a worker. Each procedure name identifies one function or outbox. Each relation name identifies one inbox, view or generated execution relation. `Pipeline.make` rejects duplicates within either namespace.

`Fn.Logical` describes a function without its worker implementation. The engine uses its error schema to reconstruct typed failures when reading execution history.

Each query describes its operations through `from`, `steps` and `select`. `query.schema` describes one output row after projection and narrowing. `Schema.toRepresentation(Schema.toCodecIso(query.schema))` exposes structural fields and tags while keeping a number parsed from text numeric. Keep the codec to check narrowed cases and reconstruct native values. The [schema properties](packages/pipelines/test/LogicalPlan.test.ts) exercise these guarantees.

`Pipeline.Statement` is a query or an inbox insert. Building either does no work. `pipeline.evaluate(statement, options)` waits by default. With `wait: false` it returns a `Pipeline.Evaluation`, an Effect that waits for that execution each time you yield it. Only insert evaluations expose an ID.

For an insert, `wait: false` returns after the engine commits the batch. The default wait or `yield* evaluation` returns `void` after outstanding work through that input finishes, including the downstream logical calls it unlocks. By then every delivery it causes is in the outbox, but the destination may not have it yet. Later inserts cannot extend the wait's input range. A queued logical call that nothing needs any more is not outstanding.

Derive completion from committed logical calls in that input prefix. The engine records a delivery in the same commit as the change it carries, so for an insert the delivery is done at that point. Writing it to the destination happens afterwards. A slow, failed or stopped delivery never holds or fails a wait. Applications follow it through `outbox.deliveries`.

One worker reply can answer logical calls that different batches requested. An engine may count everything that follows from such a reply toward the earliest of those batches. A wait can then also cover, or fail because of, work that a later batch unlocked. It can end before a logical call that a later batch requested first, but only if an installed query fails when run over the wait's own inputs alone.

Running `pipeline.evaluate(query)` captures finite inbox inputs and returns rows. With `wait: false` the query captures its inputs when started, not when awaited. A finite query settles upstream logical calls before consuming their aggregates, while a continuous view can publish intermediate aggregates. A new projection can dispatch expensive functions across the entire history. Its result stays private, but installed views and outboxes can observe the execution facts.

Registering a view or outbox requests continuous maintenance, even without a subscriber. `snapshot` reads an installed result and `subscribe` follows its changes. Neither waits for inference. A snapshot with pending logical calls is valid even if inference takes twenty minutes. A snapshot always gives the rows of the view's query, so a global aggregate has a row before the first insert. LocalPipelineEngine looks for logical calls and deliveries at a new pipeline's first commit, normally an insert, so registration alone starts neither.

## What every engine owes a pipeline

The programming model describes relations. Incremental maintenance is an execution strategy. For a fixed plan, the same input facts and recorded function outcomes must produce the same rows, including duplicates, regardless of batch size, storage layout or evaluation strategy. A snapshot has no implicit order.

- **Input:** `pipeline.evaluate(inbox.insert(rows))` validates the whole insert and commits new facts together. Without `key`, each occurrence counts. With `key`, the first accepted row per key wins within a pipeline and inbox, including repeats within one insert. When every key is already present, return the evaluation ID and wait boundary of the latest commit among those records.
- **Execution:** Share active demand by function and key. Preserve committed outcomes for the engine's stated lifetime. Only `deterministic: true` allows the engine to reconstruct an outcome instead of retaining it. Neither handler placement nor batch composition may change the answer.
- **Observation:** A subscription starts with an `Insert` for every current row, then yields groups of `Insert` and `Remove`, one per occurrence. Applying the groups so far must give the rows of some commit. Groups can combine commits but cannot split a replacement.
- **Delivery:** An outbox requests change batches. Together, the batches must add up to the rows of its query. Once committed, a delivery survives a later retraction within the engine's state lifetime. A retry must preserve the delivery ID and payload. A destination can receive the same write twice if its acknowledgment is lost. Consumers that need every occurrence should query immutable events with explicit identities rather than infer history from net changes.

Engines can choose different batch boundaries, polling intervals, storage layouts and commit protocols. Their execution histories can differ. A query over physical calls reports the work the engine authorized. Equal application inputs alone do not imply equal attempt counts, costs or intermediate snapshots.

CDC belongs to the connector. For example, [@tractorbeam/connect-github](packages/connect-github/src/GitHub.ts) selects the latest event **before** filtering deletes. Filtering first would resurrect the previous issue. A different connector might order by source revision instead of arrival offset. Neither requires an inbox mutation API.

```ts
const current = Query.from(Events)
  .distinctOn(
    (event) => event.id,
    (event) => [desc(event.at)],
  )
  .where((event) => eq(event.deleted, false))
  .select((event) => ({ value: event.value }));
```

## Four boundaries keep the programming model portable

| Boundary | Owns | Example |
| --- | --- | --- |
| Programming model | The logical DAG, schemas, identities and duplicate semantics. A pipeline names even unused declarations. | [Pipeline](packages/pipelines/src/internal/registration/pipeline.ts), [Query](packages/pipelines/src/internal/query/query.ts), [Fn](packages/pipelines/src/internal/fn.ts), views, inboxes and outboxes |
| Engine contract | Register a plan. Provide `Pipeline.Service` for `evaluate`, `snapshot` and `subscribe`. Preserve the semantics below across physical plans. | [PipelineEngine](packages/pipelines/src/internal/engine.ts) and its [schema checks](packages/pipelines/test/AnalyticsPipeline.test.ts) |
| Engine implementation | Pick a physical plan, discover demand, admit and dispatch work, recover progress and publish results. Each backend chooses its own services. | [LocalPipelineEngine](packages/pipelines/src/internal/local/engine.ts) checks the [scheduler’s](packages/pipelines/src/internal/scheduling/scheduler.ts) choice against shared [resource budgets](packages/pipelines/src/internal/scheduling/scheduler.ts), commits the physical call and dispatches it through Effect RPC. |
| Physical substrate | Evaluate and store the selected plan. The substrate needs no knowledge of functions, retries or workers. | LocalPipelineEngine stores facts and evaluates queries in [SQLite](packages/pipelines/src/internal/storage/storage.ts). |

Like Effect Workflow, the SDK distinguishes the backend service from the operations an application performs on one running instance. `register` is the handoff. A hosted adapter can delegate the whole plan to a remote service. A local adapter can drive execution from `evaluate`. Both can implement `PipelineEngine` without implementing a shared database API.

For example, a local engine can discover missing keys by scanning a snapshot. Another engine can maintain the same demand and outcome relations incrementally. Only the engine assigns meaning to those relations. The substrate that evaluates them never calls a worker or makes a scheduling decision.

Applications choose a supported engine by providing a layer. `PipelineEngine` names the portable requirement, errors and observation types. `LocalPipelineEngine.layerSql` runs against the SQLite client you supply. The SDK keeps registration, plans, scheduling and the worker protocol under `src/internal/` so these can change together without changing application code.

## Where the contracts belong

`PipelineEngine.register` returns `Pipeline.Service`. A plan the deployment cannot serve is a defect. Examples are a view with a missing or cyclic input, a function without a worker procedure, a function that the pipeline and its worker declare separately, and a procedure that uses a resource the pipeline doesn't list. Each engine owns planning, admission, isolation, recovery and its storage and wire formats.

[LocalPipelineEngine](packages/pipelines/src/internal/local/engine.ts) uses the SDK’s private [PipelineEngine.makeUnsafe](packages/pipelines/src/internal/engine.ts) adapter to check inbox rows before dispatch and decode collected rows, snapshots and changes against the requested schema. The `Encoded` contract uses `Schema.toType`: a number parsed from text reaches the backend as a number. The backend still receives the logical plan and queries. It must return the right rows for the requested pipeline and view, which schema checks alone cannot establish.

A [worker](packages/pipelines/src/internal/worker/worker.ts) groups procedures in an Effect `RpcGroup`. Pass the implemented pipeline directly to host all its procedures. A dedicated HTTP endpoint can use `Worker.make(EmbedTrace.toLayer(...))` to host just the embedding function. The local assignment queue can send any procedure to any worker polling it, so each polling worker must implement every procedure in that queue.

A planner can read physical settings and resource mappings from RPC annotations without building clients or resolving secrets. `Worker.make` collects two sets of dependencies separately. The queue runs the resource setup Effect to check capacity without a model client. `Worker.run` builds the handler layer to invoke the model without access to the shared budget.

For outbound execution, `Worker.run(Analytics)` requires the handlers' dependencies and `Worker.Client`. [WorkerHttp.layer](packages/pipelines/src/WorkerHttp.ts) supplies that typed control client using Fetch and JSON.

```ts
const Live = Layer.merge(ModelLive, WorkerHttp.layer({ url }));
const slot = Worker.run(Analytics).pipe(Effect.provide(Live));
```

For push execution, acquire `yield* WorkerHttp.toHttpEffect(Analytics)` for an Effect server or `yield* WorkerHttp.toWebHandler(Analytics)` for a Web Request handler. Keep the enclosing scope open while serving requests. The host must authenticate callers before forwarding requests. The endpoint executes physical calls; the forwarding slot owns renewal and completion.

## Assignment is the engine's decision to authorize one physical call

An embedding batch can spend the last available slot and the last tokens in a shared account. If the engine hands it to a worker and crashes before recording that decision, a replacement engine can spend both again. A saved inbox and a cache of completed answers cannot close that gap.

The engine commits each start before dispatch and each result before acknowledgement, including for functions without resource requirements. Only outbound workers can reconnect to report a result. On restart, their leases still occupy capacity until completion or expiry, even before the owning pipeline registers. In-process and direct HTTP physical calls lose their reply channel. The engine treats interrupted attempts as indeterminate and retains their charges.

| Boundary | What the engine must commit | What a restart or a lost reply means |
| --- | --- | --- |
| Work becomes necessary | The logical call or delivery and its input, including any dependency that blocks it | Pending work can be derived again. It has spent no capacity. |
| Before a worker can run | One physical call ID, ordered logical inputs and attempt numbers, authority to complete, expiry and all resource reservations together | The attempt counts. Recover the outstanding reservation before admitting competing work. Never infer that an unacknowledged assignment was unused. |
| Before acknowledging a report | Validate current authority and input correspondence. Commit the reply, reported usage, effects on logical calls or deliveries, release of occupancy and a receipt together. | A repeat of the accepted report gets the same acknowledgement without executing again or duplicating usage. A conflicting or superseded report cannot overwrite it. |
| Authority expires without a report | Close the physical call without a known result and release occupancy once. Keep the resource charges. | Retry only with budget left, a new physical call and fresh admission. A late worker cannot change the result. |

The scheduler proposes a batch. Only the engine can grant it, after rechecking that the work is still pending, the worker can run it and all resources allow it at the same observation. Never hold a storage transaction open across a physical call. A deployment can optimize local dispatch only if it preserves these boundaries.

Keep authority private. Applications should be able to answer three questions with ordinary queries: which work is waiting and why, which physical call spent capacity, and which result did the engine accept? Use the same physical call ID in resource history and execution history. Count a batch once for concurrency and once per input for requested quantities. Neither number establishes what a provider billed.

Test the boundaries by interrupting the engine on both sides of each commit. Race two workers for the last slot, restart with a full slot and an empty token bucket, lose a completion acknowledgement, and submit a stale result after reassignment. Assert execution history, capacity and observable results together. A successful replay of a suspended parent uses a new physical call within the same logical attempt. Retrying an outbox write preserves its delivery ID. Neither mechanism guarantees that an external side effect happened only once.

## Resource history belongs to a pipeline, limits to a deployment

For each declared resource `R`, `R.physicalCalls` is the pipeline's canonical history of physical calls that used it. Each start adds one row with `physicalCallId`, `functionId`, `startedAt`, `status`, `members` and `usage`. The status tag is `Running`, `Completed`, `Rejected` or `Indeterminate`. Each ordered member carries `{ logicalCallId, attempt, request }`. Preserve the request charged at start and the raw typed amounts reported in `usage`, including repeated observations. Reading history creates no demand.

`R.usage` exposes one row per observation as `{ physicalCallId, functionId, sequence, amount }`. An empty `usage` array produces no rows here. It says nothing about the amount spent. A null measurement is unknown; a reported zero is known. Aggregate requests and observations independently by physical call ID. Expanding both arrays together multiplies each observation by the batch size.

Policies see the resource across pipelines. `batch` and `queued` have one `{ request }` per proposed or queued input. `physicalCalls` has one `{ sequence, physicalCallId, startedAt, members: [{ request }] }` per start, where `sequence` orders starts across pipelines, and `running` keeps only those still occupying capacity. `clock` supplies one `{ now }` observation. A policy can count slots without expanding members or sum requested quantities without consulting provider usage.

## Query results preserve occurrences

Reuse ordinary queries as TypeScript values with `Query.from(query)`. Register a view to promise continuous maintenance and passive reads by name. The engine decides what to store. An outbox may share a view's storage but doesn't publish its query result as a view.

`Query.from(outbox.deliveries)` exposes the current state of each delivery. `Query.from(outbox.physicalCalls)` exposes individual write attempts keyed back to the delivery by `logicalCallId = deliveryId`. A worker executes a write without suspension. The engine retries in commit order under the outbox's policy. An exhausted delivery remains at the head of that outbox and blocks later writes to it.

`over` computes an ascending prefix through the current row. `partitionBy` starts a separate prefix for each key. Use a unique numeric order within each partition; a tie fails evaluation. The window orders the calculation, not the output rows. A step computes every window it mentions, over every row, before any row takes a branch. A tie, an overflow or a function call inside a window therefore counts even if no row reads the window's result. Join predicates can reference window results projected by either input but cannot define windows.

`join`, `leftJoin` and `crossJoin` expose `{ left, right }` to preserve both schemas. A left join makes each right column nullable. `whereExists` and `whereNotExists` keep only the left columns and never multiply a left row by its number of matches.

Group keys become output columns alongside the metrics. With no input, grouped queries produce no rows. A global aggregate produces one row: counts return zero, numeric reductions return null and `arrayAgg` returns an empty array. `count()` counts rows. `count(column)` skips nulls. `count(distinct(column))` deduplicates only that aggregate's non-null inputs. `.distinct()` deduplicates whole projected rows.

`arrayAgg` preserves nulls and multiplicity. Grouped and global collections use canonical value order so equal multisets yield identical arrays and function keys. Window collections follow the window order. `distinct` keeps one copy of each value, including null, at its first position.

Division by zero returns null. Non-finite results from `add`, `sub`, `mul` or `div` and overflowing totals in `sum` or `avg` fail evaluation at the operation. `caseWhen` evaluates only the selected branch, apart from windows. `cosineSimilarity` requires finite nonzero vectors of equal dimension; invalid operands fail evaluation.

## Fn maps values to values and preserves multiplicity

Within an authorized pipeline, [Fn](packages/pipelines/src/internal/fn.ts) prefixes the memo key with the function ID and its `version`. `key` selects the input fields: omitted or `"input"` selects the whole input, `["model", "text"]` selects those top-level fields in order, and `[]` selects none. Curated functions also include their tag and static configuration. For `Ai.generateObject`, the template text and input paths participate in every key, even `key: "input"` and `key: []`.

Equal keys share one logical call, including work in flight. The scheduler can choose any representative input. Different functions never share a logical call or outcome. `batch.key` selects compatible inputs independently of logical identity. Neither projection runs user code.

Compose durable work in the query. In `Analyze.call(Render.call(row))`, the engine sees both functions and waits for a successful render before requesting analysis. A worker can run arbitrary TypeScript in `Render`, and `Analyze` can key on the resulting string. A helper called inside a handler shares that handler's retry and recovery boundary.

Three copies of a trace produce one demanded key and, on success, three copies of its analysis. To request three independent observations, include a distinct sample or event ID in each key. Change the function's `version` when a new provider should answer every question again. Include a model version in the selected fields when one query needs answers from both.

A logical call ID stays stable across retries. A physical call ID identifies one authorized batch. Each row of `Fn.physicalCalls` lists the logical calls it served in `members`, with an attempt number and optional result for each. Its `status._tag` is `Running`, `Completed`, `Rejected` or `Indeterminate`. `Rejected` carries a `reason`, such as a handler defect or a wrong number of results, and stays on record after the pipeline reopens. A batch of three distinct keys followed by a retry of one key produces three logical calls, two physical calls and four attempts.

Replay can produce several rows for the same attempt. Count distinct `(logicalCallId, attempt)` pairs to measure attempts against the retry budget. A started attempt counts even if the worker never replies. Keep each physical reply immutable across retries and replay. Record dependencies separately, linking a suspension's physical call and parent logical call to each child logical call.

`Fn.logicalCalls` exposes one current `status` per memo key. Its `_tag` is `Queued`, `Running`, `Suspended`, `Retrying`, `Stopped`, `Indeterminate`, `Succeeded` or `Failed`. Only `Succeeded` carries a `value`, only `Failed` carries an `error` and only `Stopped` carries a `reason`. `Queued` means the logical call has never started. `Stopped` means the engine can't dispatch the logical call and won't try again until the pipeline is reopened. A retryable failure remains visible in physical history while the logical call is `Retrying`. Exhausting the budget without a reply leaves the logical call `Indeterminate`. Reading `Fn.logicalCalls`, `Fn.physicalCalls` or `Fn.dependencies` creates no demand.

Demand contains distinct keys across all uses of a function. Joining successes back to the original rows preserves duplicates. For one use with non-null string inputs, the relational model is:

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

### Determinism lets an engine reconstruct outcomes

`deterministic` defaults to `false`. Preserve committed observations, including typed failures, because another read or model call may produce a different answer. Durability does not guarantee exactly one external call before commit.

`deterministic: true` promises that every representative of a key produces the same value or typed failure under the fixed implementation. Repeating it must be safe. Decoding immutable bytes qualifies. Fetching current GitHub state, reading a clock or sending a notification does not. This promise comes from the author; TypeScript cannot verify it.

### Demand controls output multiplicity, not observation identity

At weight 3 → 2, retract one output copy. At zero, the join removes all output. If demand returns for the same key, it joins the in-flight logical call or reuses its recorded outcome, including a typed failure. Otherwise, combining a deletion and reinsertion into one update could change which answer a query sees. A fresh observation needs a distinct key in the input data.

A queued logical call starts only while an installed query, a running finite query or an unfinished parent needs it. If all of its demand goes away first, it stays `Queued` and costs nothing. If demand returns, the same logical call runs. A logical call that has started keeps running, and one between attempts still retries.

`batch` groups independent computations for transport. A handler that ranks an item against its batch peers changes the question when a retry regroups the batch. Model a meaningful cohort as one explicit input. Output length alone cannot establish independence.

### Query exposes the plan; TypeScript owns control flow

Use `Query` for work the engine should optimize before execution. A query can expose a filter, a join and a function call even when the engine cannot predict how many rows will reach the call. A function body stays opaque to the planner.

Use ordinary TypeScript for control flow inside a function. For `if (invoice.confidence < 0.8)`, the worker decides whether to request a review once it has the invoice. The engine can share, batch and schedule the logical calls it sees at runtime. It cannot plan both branches or reliably price the whole computation in advance. We accept that tradeoff to keep one declarative language: don't add symbolic control flow to handlers or try to compile arbitrary TypeScript into `Query`.

### Call functions directly from replayable handlers

Use `Render.call(row.document)` in a query and `yield* Render(document)` in a single-input handler. Both use the same `Fn.make` declaration, memo key and scheduler. Register each function in the pipeline once. Calling a function adds it to the handler's Effect requirements, and registering that function in the same pipeline or worker satisfies the requirement. A pipeline that leaves out a child therefore doesn't type-check. The types can't compare a pipeline with a worker built separately, so an engine must stop a parent that requests a function its pipeline doesn't include. Ordinary helpers run on the worker without creating logical calls. Batch handlers can serve as leaves; the engine can regroup their inputs between physical calls.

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

`Fn.all` lets each branch discover missing answers independently and returns results in input order. Ordinary concurrent `Effect.all` can interrupt siblings on the first suspension. The worker uses Effect's `Workflow.suspend` and `Workflow.intoResult` and releases its slot when it reports missing inputs. Tractorbeam owns the dependency graph. It doesn't implement `WorkflowEngine` or inherit parent interruption, durable clocks or deferreds.

Each physical call returns an Effect `Result` per input or suspends with a list of child requests. The engine preserves the suspension reply and records each requested input and its child logical call ID in a separate dependency record. `Query.from(Extract.dependencies)` exposes the parent and child IDs, the physical call ID and the child function ID. Two different inputs can share one child ID. On replay the worker receives the result paired with each input the parent requested.

The engine decides readiness from execution history alone. A result from the latest suspension makes the parent runnable. Earlier results, including typed failures, stay available without repeatedly waking it. An indeterminate child leaves the parent indeterminate. The engine encodes child results only when dispatching the parent.

`Query.from(Extract.physicalCalls).unnest((p) => ({ member: p.members }))` shows the attempt number the engine authorized for each physical call. Suspension leaves the attempt open, so replay continues immediately on the same number. A retry advances the number and applies backoff, even when the parent already has child results.

The engine may restart the handler from the beginning as child results arrive. **Authors must keep the code between calls deterministic.** Given the same input and recorded child outcomes, the handler must request the same work and produce the same result. The SDK does not enforce this contract.

For example, passing `Date.now()` to a child on each replay can create a fresh memo key every time. The parent may never finish and each replay may incur another inference charge. Pass the timestamp as input instead. Avoid randomness, mutable process state and direct I/O in replayable code: they can change branches, repeat side effects and make results and costs unpredictable.

## Check conformance at the pipeline boundary

Run [PipelineEngineTest.suite](packages/pipelines/test/conformance/PipelineEngineTest.ts) and [PipelineEngineTest.properties](packages/pipelines/test/conformance/properties.ts) on every engine. They check observable results, including multiplicity, shared logical calls, retries and insert wait boundaries. A subscription may reach the expected state in several groups.

For example, the shared suite appends a draft, a replacement, a late revision and a deletion. The event history contains four rows. The current relation ends empty. The replacement produces one removal and one insertion in the same delivery.

Register additional checks for the guarantees or comparisons you need:

| Registration | What it checks |
| --- | --- |
| [PipelineEngineTest.durability](packages/pipelines/test/conformance/PipelineEngineTest.ts) | Rebuild the engine over the same storage. Verify accepted batches, recorded answers and acknowledged deliveries survive. |
| [LocalPipelineEngineTest.properties](packages/pipelines/test/conformance/LocalPipelineEngineTest.ts) | Exercise LocalPipelineEngine’s concurrent dispatch, delivery backoff, exhaustion and subscriptions, reopening its storage during a run. |
| [NestedCallSimulation.suite](packages/pipelines/test/conformance/NestedCallSimulation.ts) | Run generated graphs of nested calls under seeded fiber orders while leaves fail, time out and retry. Every logical call must reach the outcome its graph determines. |
| [SqliteComparison.suite](packages/pipelines/test/conformance/SqliteComparison.ts) | Compare generated queries in the common SQL subset against SQL generated separately from the engine's compiler. Resolve disagreements against the relational rules above and the [query reference](docs/reference/query.md). |

The [LocalPipelineEngine registrations](packages/pipelines/test/PipelineEngineProperties.test.ts) run every suite over in-memory SQLite. Both sides of the SQL comparison run in SQLite, so the SDK also [compares the compiler with a TypeScript evaluator](packages/pipelines/test/SqlQuery.test.ts). The portable properties check distinct window aggregates against TypeScript sets because SQLite cannot express them directly.
