# Tractorbeam Database design

This is the production design target for implementing the [engine contract](ENGINE.md) with incremental maintenance and distributed workers. The requirements below describe what a deployment must establish before claiming those capabilities. [LocalPipelineEngine](LOCAL_PIPELINE_ENGINE.md) exercises a different execution strategy and cannot establish distributed recovery or isolation.

## Architectural invariants

- The SDK describes relations. Tractorbeam Database will analyze them as DataFusion logical plans and lower supported operators to incremental circuits. Z-sets, indexes and SlateDB belong to that implementation. Other engines can evaluate snapshots. Reject unsupported plans rather than silently changing semantics.
- Workers run arbitrary customer computations as Fns. Effect services and Layers supply implementations, Schema describes values, and RPC transports work. Resource checks happen before dispatch. The engine owns accounting and conditionally commits admission outside the circuit.
- Record committed execution facts in append-only relations. Derive current state with ordinary queries. Keep hypothetical batches and scores ephemeral. Feed clock observations in as data and delay committed execution feedback by a logical step.

### Execution history outlives derived state

| Immutable facts | Derived relations |
| --- | --- |
| Inbox envelopes and call creation | Current demand and live calls |
| Physical calls, ordered membership, grants, renewals and completions | Pending work, unexpired grants, occupancy and consumption |
| Per-input replies and separate parent-to-child dependencies | Logical call status, answers by function key and parents ready for replay |
| Outbox obligations and delivery receipts | Outstanding deliveries |

Completion frees a slot without refunding the grant. Removing the last input cannot retract a committed delivery or change a call's identity. Scope history to the authorized pipeline and connections. Compact only past supported recovery and query horizons, retaining sufficient checkpoints. Payload retention can be shorter than metadata retention.

These are production requirements. LocalPipelineEngine replaces current state directly and does not implement a durable execution journal.

## Tractorbeam's DBSP operators must commute with delay

[DBSP §2.2.1, Definition 2.6](https://www.vldb.org/pvldb/vol16/p1601-budiu.pdf#page=3) imposes time invariance (TI): “DBSP only uses TI operators.” For a circuit operator `S`, require `S(delay(inputs)) = delay(S(inputs))`. Prepend one zero step to **all** input streams together. The output must gain exactly one leading zero step, with every subsequent row and signed weight unchanged. Delay moves a record without rewriting its fields. An operator that stamps rows with its current step fails this test. An operator that copies an input timestamp can pass it.

Tractorbeam also requires **snapshot equivalence** for ordinary queries. For a fixed plan, equal snapshots of all declared and compiler-supplied input relations must produce equal result Z-sets. TI alone permits memory: a one-step delay is TI but can return different previous values for identical current inputs. A snapshot query must also respect TI at startup. If it produces a row on empty input, supply an explicit initialization input rather than synthesizing a row on step zero.

The test applies to the compiled circuit. Workers, clocks, networks and delivery attempts live outside it. When their observations affect a query, persist those facts as inputs. Replay reads the recorded facts. Calling a model again is a new observation, even with the same prompt.

### How each abstraction crosses the boundary

| Abstraction | Circuit inputs and obligations |
| --- | --- |
| [Pipeline](packages/sdk/src/internal/pipeline.ts), [View](packages/sdk/src/View.ts), [Query](packages/sdk/src/internal/query.ts) | Fix the plan and literals at deployment. A view names a query. `latestBy` needs an explicit total order within each group, including ties. Worker completion order cannot break a tie. |
| [Inbox](packages/sdk/src/Inbox.ts), [Connection](packages/sdk/src/Connection.ts) | Ingress records bytes, scoped identity and receipt offset. Bind credentials and clients outside the circuit. The [GitHub fetch](packages/connect-github/src/GitHub.ts#L62) records a separate observation; a webhook cannot reconstruct what the API returned later. |
| [Fn.call](packages/sdk/src/internal/fn.ts), [Execution](packages/sdk/src/Execution.ts) | Compile demand and join the recorded outcome. Pending, failure and success depend on input facts. Never invoke `run`, consult a process cache or allocate a fresh ID while evaluating a query. |
| [Scheduler](packages/sdk/src/internal/scheduler.ts), [Resource](packages/sdk/src/internal/resource.ts) | Keep effectful selection outside. A relational policy needs explicit capacity, ordered consumption and clock inputs. Delay the clock stream too. Commit accepted claims and reservations before dispatch. |
| [Outbox](packages/sdk/src/Outbox.ts) | Commit delivery obligations at a defined boundary. Use immutable occurrence inputs when every event matters; a net frame can omit canceled changes. |

For each lowering, test both laws independently. Shift the recorded inputs together and compare every output step. Then compare the integrated output with a fresh evaluation at each snapshot, including after a retraction. A fresh evaluation must never dispatch work.

## Production deployments need additional guarantees

These requirements cover durable ingress, distributed execution and recovery across process and deployment boundaries. LocalPipelineEngine with a SQLite file supports single-writer recovery only, and an in-memory SQLite database loses its records when the connection closes.

1. **Transactional commits.** Persist an accepted [webhook envelope](packages/sdk/src/Inbox.ts#L15) and its scoped deduplication identity before acknowledging receipt. For a pull, commit the page with the cursor that advances past it. Separately, commit the consumer checkpoint and corresponding [outbox deliveries](packages/sdk/src/internal/outbox.ts#L13) together. Otherwise a crash can lose an acknowledged input or advance past an undelivered change. No transaction spans a worker's network call.

2. **Stable identities.** Allocate a UUIDv4 per logical call or delivery and another per physical call. Preserve logical IDs across retries, regrouping and gaps in demand. [GitHub's refresh input](packages/connect-github/src/GitHub.ts#L57) distinguishes edits to one issue by delivery ID. [The local scheduler’s transient IDs](packages/sdk/src/internal/scheduler.ts#L9) cannot identify work across restarts.

3. **Atomic work claims.** Recheck eligibility and reserve work and shared capacity together. Reject stale completions after reassignment. Two [concurrent selections](packages/sdk/test/Assignments.test.ts) can each observe the last [available slot](packages/sdk/src/internal/resource.ts). Only one may acquire it. A lease cannot prevent a stale worker from contacting a destination, so the adapter still needs destination-side deduplication or fencing.

4. **Durable execution records.** Persist terminal [function outcomes](packages/sdk/src/internal/fn.ts#L77) independently of atomic publication. If one physical batch fails, let other valid claims renew and complete. Recovery must reuse completed durable calls without exposing partial query results or outbox changes. A [GitHub fetch](packages/connect-github/src/GitHub.ts#L62) can return different data on replay. Keep typed failures distinct from missing work.

   Retain attempts, outcomes, pending deliveries and receipts through recovery and deployment cutover. A lost acknowledgment leaves an uncertain delivery to retry under the same ID. Retracting the originating row cannot erase that obligation. Define retention against supported replay points before compacting history.

5. **Logical time and progress.** Resume across restarts without gaps or double counting. A frame can span commits but must preserve duplicates and never expose half of [a committed update](packages/engine-test/src/PipelineEngineTest.ts). To preserve every event boundary, store each occurrence as a distinct row. [GitHub's latestBy](packages/connect-github/src/GitHub.ts#L73) orders notifications by receipt offset, independently of worker completion order or provider revision.

6. **Safe feedback.** Let committed starts, results and receipts affect subsequent scheduling decisions. A [physical call](packages/sdk/src/internal/physicalCall.ts) can consume the last slot. Retracting the selected row must not undo the reservation. Likewise a successful receipt can remove outstanding demand without deleting the receipt. Require a logical delay across execution feedback, even if ordinary queries reach a fixed point within one step.

7. **Isolation and authorization.** Scope reads, claims, writes and result reuse to authorized pipeline and connection identities. Check access at execution as well as plan construction. Two [named connections](packages/sdk/src/Connection.ts) can share a client type without sharing inbox bytes or cached responses. The [worker layer](packages/sdk/src/internal/worker.ts) checks dependencies at compile time; it cannot authorize a runtime request.

## Resource policies as query plans

Key reservations and accounting by deployment and resource name. Include the originating pipeline and physical call ID on each grant for attribution. Two pipelines racing for the last slot must contend on the same resource even when they write disjoint call histories. Authorize policy evaluation over the shared demand separately from application reads of another pipeline's data.

The deployment constructs each [resource policy](packages/sdk/src/internal/resourcePolicy.ts) once from symbolic inputs. A hosted engine receives the plan and never executes the customer's builder. The builder receives `{ candidate, pending, active, admitted, clock }` scoped to the resource. `candidate` projects the proposed physical call to one demand per logical input, preserving duplicates. It has no durable candidate ID. `clock` contains one row with `now` in milliseconds. All inputs describe the same observation. Evaluating a policy must never dispatch a Fn or spend capacity.

### One policy answers one question about one physical call

Return exactly one row with at least one [decision column](docs/reference/engines.md#share-a-quota-across-functions), even over empty history. Surface malformed results as configuration errors without issuing a grant.

`Resource.all` and requirements across resources use the same rule. Any `fits: false` makes the grouping impossible. Split it or reject an impossible singleton as `Unschedulable`. Otherwise wait if any `eligible` is false or any `readyAt` lies in the future. Use the latest lower bound for each candidate and the earliest of those deadlines across candidates. Compare ready candidates by descending `score` in declaration order, then FIFO. The engine rechecks all hard constraints and commits the grant and charges together.

For example, with one slot left, two independently evaluated batches can both be `ready`. Only one may commit. The second must observe the first grant before it can proceed. A batch too large for the bucket is `impossible` even when every slot is occupied; a batch that fits a full bucket but exceeds its current balance is `waiting`.

### Lowering a parameterized policy

Treat one physical call's demands as a scoped relation with one row per logical input. Preserve duplicate values and include an explicit position when order matters. The plan can join this input with maintained accounting relations. Keep the input private to evaluation. The engine writes a grant only when it starts a physical call.

DataFusion 55 binds [scalar placeholders](https://docs.rs/datafusion-expr/55.0.0/datafusion_expr/logical_plan/enum.LogicalPlan.html#method.with_param_values) to values. A [table scan](https://docs.rs/datafusion-expr/55.0.0/datafusion_expr/logical_plan/enum.LogicalPlan.html#variant.TableScan) gives the lowerer a named, typed input independent of batch length. TODO: lower that scan to a local input port. Compare evaluating one call at a time with batching alternatives under a private grouping key. Isolate each call's aggregates and windows, including global aggregates over empty filtered inputs. Never partition shared history by the grouping key.

## Assignment recovery and authorization

TODO: Authenticate deployment binding and persist claims, reservations and completion receipts before acknowledgement. Fence stale tokens even after a restart. Sign hosted push requests over the serialized HTTP body and verify before decoding. Test lost replies across restarts and bound renewal and completion deadlines against the remaining grant lifetime.

TODO: Verify assignment identity and authorization independently of RPC request IDs. Effect Cluster's persisted reply keys are a useful reference, but entity sharding would constrain placement before the scheduler compares available workers.

## Tractorbeam's database owns the operator graph and storage

Consolidate equal rows before translating signed weights into changes. A weight of −2 becomes two removals. `LocalPipelineEngine` instead matches individual rows by value. Both strategies must preserve the same observable duplicates.

Keep [Constellation #3355](https://github.com/tractorbeamai/constellation/pull/3355)'s `crates/database` as the execution substrate. The SDK boundary can change without replacing the Rust graph, circuit, Z-sets or SlateDB store. These are integration targets, not guarantees the branch already implements.

- Lower symbolic queries into `algebra/operator.rs`. Let `circuit.rs` maintain traces and compute signed steps over `zset.rs`. Never run a TypeScript handler inside a retriable `commit.rs` transaction.
- `subscriptions.rs` shares output streams. `store/refreshes.rs` can publish two refreshes at the same as-of commit. A snapshot's resume token must bind the stream and refresh position, not just the branch head. Resume strictly after that position or fail if history has expired.
- Keep `transaction.rs` and `store/mod.rs` responsible for validation, ordering and SlateDB recovery. The progress that must commit with an obligation is the outbox consumer's own checkpoint. The underlying view can refresh independently if its changes remain replayable until consumed.
- Retire #3355's Actions, `CallAction`, dedicated call discovery and branch-shared result cache. Tractorbeam owns the schemas, lifetime and access policy for ordinary outcome and receipt tables. Authorize reuse before grouping consumers. Equal input values alone do not grant access to another connection's results.

TODO: At the DataFusion boundary, lower `SchemaRepresentation` directly to Arrow. Choose layouts for DateTime, bigint and bytes. Preserve struct presence separately from nullable fields so an unmatched join, `None` and `Some(Success(null))` stay distinct. Reject ambiguous tags and unsupported shapes with their field paths. Query predicates can narrow the possible cases beyond what the layout alone expresses.

## An outbox records history before scheduling

For [Investigations](examples/analytics/src/Analytics.ts#L88), the connector selects changes to publish. In a single transaction, compare the consumer checkpoint with the expected predecessor, insert each obligation with its immutable signed payload, and advance the checkpoint. A crash before commit replays the frame. A crash after commit finds the advanced checkpoint. An empty frame can still advance progress. A retraction in a later frame is a new fact and cannot delete the original obligation.

```sql
CREATE VIEW outstanding AS
SELECT d.* FROM deliveries d
WHERE NOT EXISTS (SELECT 1 FROM receipts r WHERE r.id = d.id);

CREATE VIEW ready_deliveries AS
SELECT d.* FROM outstanding d CROSS JOIN clock
WHERE NOT EXISTS (SELECT 1 FROM outstanding prior
                  WHERE prior.lane = d.lane AND prior.seq < d.seq)
  AND NOT EXISTS (SELECT 1 FROM delivery_claims c WHERE c.id = d.id)
  AND d.attempt < d.max_attempts
  AND (d.retry_at IS NULL OR d.retry_at <= clock.now);
```

This example uses one ordered lane per partition, with unique sequence numbers per lane. `TopK(1)` per lane can select the head. Exclude claimed, delayed or exhausted heads **after** selecting the oldest outstanding obligation. Otherwise later changes can overtake a write the destination hasn't acknowledged. An exhausted head stays outstanding and blocks its lane. Input receipts don't depend on it: they finish once the delivery is recorded. An unordered connector can omit the head selection. Never split a multi-key transaction into independent lanes unless the connector allows it.

## Feedback crosses a commit

The runtime selects a batch. In a short transaction it rechecks authorization, live demand or outstanding identity, eligibility, and capacity, then writes claims and reservations. Use authoritative transactional reads here: an eventual view alone can be stale. After commit, workers run outside the transaction. Another transaction checks the attempt token, releases reservations and writes the outcome or receipt. Retryable failures record an attempt and next eligible time without writing a terminal result. The next circuit step sees these writes. There is no recursive `Fix` around external work.

## The engine decides, the database remembers

The engine and the database meet at one small interface. The engine decides what a reply means, which batch to run next and when to stop. The database stores rows, answers queries, keeps installed views current and says whether a transaction landed. It knows nothing about functions, retries or workers.

The engine doesn't call this interface directly. A module between them, [engine storage](packages/sdk/src/internal/engineStorage.ts) in LocalPipelineEngine, offers operations in the engine's terms, such as starting a physical call with its lease and charges. It alone defines tables and opens transactions.

```ts
interface Database {
  // Tables and views, once per registration. Each table names its primary key.
  define(...definitions: readonly (Table<any> | View<any>)[]): Effect<void, DatabaseError>;
  // Runs `body` as one transaction. Fails with Conflict if a concurrent write changed what it read.
  // Fails with ViewError if an installed view can't be computed from the new rows.
  transaction<A, E>(
    body: Effect<A, E, Transaction>,
  ): Effect<A, E | DatabaseError | Conflict | ViewError>;
  get<A>(table: Table<A>, key: string): Effect<A | undefined, DatabaseError>;
  query<F>(query: Query<F>): Effect<readonly Row<F>[], DatabaseError>;
  // One view's rows with a cursor, then its net changes after that cursor.
  snapshot<F>(view: View<F>): Effect<Snapshot<F>, DatabaseError>;
  // One view's current rows. The view need not be installed.
  rows<F>(view: View<F>): Effect<readonly Row<F>[], DatabaseError | ViewError>;
  // Every use of a function by a view's query, as far as recorded answers show.
  uses(view: View<any>): Effect<readonly Use[], DatabaseError | ViewError>;
  // Starts a finite query. Each run of the inner effect returns its rows, or the uses it waits for.
  read<F>(
    view: View<F>,
    fixed: ReadonlyMap<string, Query<any>>,
  ): Effect<Effect<Progress<F>, DatabaseError | ViewError>>;
  // The key that a query uses to look up a call with this input.
  memoKey(answers: Answers, input: unknown): Effect<string, DatabaseError | SchemaError>;
  subscribe<F>(view: View<F>, after: string): Stream<Frame<F>, DatabaseError | InvalidCursor>;
}

interface Transaction {
  get<A>(table: Table<A>, key: string): Effect<A | undefined, DatabaseError>;
  query<F>(query: Query<F>): Effect<readonly Row<F>[], DatabaseError>;
  // Writes one row under its primary key and returns it as a later read will.
  put<A>(table: Table<A>, row: A): Effect<A, DatabaseError | SchemaError>;
  delete<A>(table: Table<A>, key: string): Effect<void, DatabaseError>;
  // One view's rows, including the effect of this transaction's writes.
  rows<F>(view: View<F>): Effect<readonly Row<F>[], DatabaseError | ViewError>;
  uses(view: View<any>): Effect<readonly Use[], DatabaseError | ViewError>;
  // How an installed view's rows differ from before the transaction, and the uses it gained.
  changes<F>(view: View<F>): Effect<readonly Change<F>[], DatabaseError | ViewError>;
  newUses(view: View<any>): Effect<readonly Use[], DatabaseError | ViewError>;
}
```

### What each side can rely on

- **A transaction reads its own writes.** Queries inside it see staged rows, encoded and decoded as the database will return them. The engine never needs to know how a row is stored.
- **A transaction reports what happened.** If the connection drops during a commit, the database finds out whether the transaction landed. If it can't tell, it refuses further writes until it reopens.
- **Bad data and an unavailable database fail differently.** A row its table can't encode is a `SchemaError`. The engine can reject the answer that produced it. A `DatabaseError` says nothing about the answer.
- **Reads name what they need.** The engine asks for unfinished calls, a call by its memo key or a lease by its token. It never loads a table to find a row. The database chooses the index.
- **Rows have no order.** Where order matters, as it does for deliveries to one outbox, the row carries an explicit sequence number.
- **No query runs a handler.** The database reads recorded answers. It never calls a function to find one.

### What stays in the engine

Choosing a batch, talking to workers and interpreting a reply are decisions, so they stay above this interface. A call that can't be dispatched is recorded as `Stopped`, and reopening the pipeline resumes it. Resource limits cross it. The database computes usage from recorded grants, and the engine decides whether to admit more work.

### Demand is a relation

Evaluating a view also discovers which functions to call. A callback from the evaluator could report them, but then no database could maintain the view. Instead the SDK rewrites each call in a query into ordinary queries. Nothing changes for applications, and the database needs no new operator. [`demand`](packages/sdk/src/internal/demand.ts) derives `uses` for every call in a query. `define` installs each as a view, and LocalPipelineEngine creates calls only from their rows.

Take `Query.from(Traces).select((t) => ({ id: t.id, category: Analyze.call(t.messages) }))`. It becomes:

```ts
// One row per use of the function, before any answer is known.
const uses = Query.from(Traces).select((t) => ({
  id: t.id,
  input: t.messages,
  key: Analyze.memoKey(t.messages),
}));

// How many rows need each call.
const demand = Query.from(uses)
  .groupBy((u) => ({ key: u.key }))
  .aggregate(() => ({ rows: Query.count() }));

// The calls nobody has recorded. The engine creates one per key.
const missing = Query.from(uses)
  .antiJoin(Analyze.logicalCalls, (u, call) => eq(u.key, call.memoKey))
  .select((u) => ({ key: u.key, input: u.input }))
  .distinct();

const answers = Query.from(Analyze.logicalCalls)
  .where((call) => eq(call.status._tag, "Succeeded"))
  .select((call) => ({ key: call.memoKey, value: call.status.value }));

// The view itself. A row without an answer waits, and duplicates survive.
const analyzed = Query.from(uses)
  .join(answers, (u, answer) => eq(u.key, answer.key))
  .select(({ left, right }) => ({ id: left.id, category: right.value }));
```

With an explicit function `key`, several inputs can share one key. `missing` then returns one row for each input, and the engine picks any of them.

#### The rewrite must keep what the evaluator does

- **An untaken branch demands nothing.** `uses` for a call inside `when`, `coalesce`, `and` or `or` keeps only the rows that reach it. A row waits only for the calls it reaches. A window is the exception: it reads every row before any row takes a branch, so a call inside one is always demanded.
- **Sibling calls start together.** Compute every call's `uses` before joining any sibling's answers. Otherwise the second call waits for the first.
- **Nested calls start in order.** In `Analyze.call(Render.call(row))`, `uses` for `Analyze` reads the join with `Render`'s answers.
- **An unanswered row stays until the step ends.** Left-join the answers and drop unanswered rows last. A window must still count a row whose other column is waiting, and must skip a row whose own input is waiting.

#### Deriving demand and joining answers are separate steps

`demand` returns one `uses` query per call and leaves the view's own query alone. Inside these queries a call means "the recorded answer for this key", and a row without one waits.

A database that compiles queries also has to look up each remaining call in `answers`, as `analyzed` does above. [`compile`](packages/sdk/src/internal/sqlite/query.ts) does this for SQLite with a scalar subquery, where SQL null means the answer is missing and the text `null` is an ordinary null. TODO: write that step for Tractorbeam Database. The rules about unanswered rows apply to it.

#### One transaction handles one cause

The engine does this for each accepted input or worker reply:

1. Write the fact: the input rows, or the outcome of each call in the reply.
2. For each installed query, in dependency order, read the uses it gained. Write a queued call for each key that has none. Where an unfinished call exists, move it to this cause's input position if that is earlier. This is how a wait for an earlier insert covers work that a later insert requested first.
3. If the query belongs to an outbox and its rows changed, write one delivery.

A query over call history comes after the queries that make those calls, so one pass is enough. Registration rejects cycles.

A batch reply can answer calls from several input positions. Everything that follows counts toward the earliest of them. That can make a wait for an earlier insert cover work that a later one unlocked, but no wait ends before its own work does. Each step moves work further along an acyclic pipeline, so this can't keep a wait open forever.

A finite query uses the same rewrite over input rows up to the position where it started. `demand` gives each call a level, and a finite query settles one level before it reads the next, so it never sees a partial aggregate, join or window. Within a level, a row moves on to its next nested call without waiting for other rows. Calls have no input position, so it still copies any execution history it reads when it starts.

A handler that requests a child is not query demand. The engine records that request and creates the child itself.

#### What the database must provide

| Requirement | Status |
| --- | --- |
| A transaction reads views that include its own writes. `uses` must never lag. | #3355's `Transaction.query` documents this. TODO: confirm it for installed views, and never make it eventual. |
| `memoKey` gives one input the same key every time. | The database computes every key, including those for calls a handler requests, so the SDK never has to match its bytes. Changing how a database writes a key would run paid calls again. |
| Two writers can't create the same call. | Key calls by memo key, as LocalPipelineEngine does. The second writer gets `Conflict`. |
| A write that makes a view fail, such as by an overflow, fails differently from an unavailable database. | `transaction` fails with `ViewError` and commits nothing. The engine rejects the answer on this and stops on a `DatabaseError`. TODO: confirm #3355 can tell them apart. |

#3355 can also find calls through `CallAction` and `due_calls`. Don't build on them: they put functions, versions and service users inside the database. `missing` gives the engine the same list through an ordinary view.

#### Build it in LocalPipelineEngine first

1. Derive `uses` with a function from query to queries. **Done.** A [property test](packages/sdk/test/Demand.test.ts) generates queries, inputs and answers, then checks that it finds each call the evaluator's callback receives, the same number of times.
2. Let the database own views. **Done.** `define` installs a view with its query, a query over stored tables for each relation it reads, and one for each function's recorded answers. The database evaluates it again at the end of a transaction and keeps the version. `publish` is gone. `changes` tells engine storage what a transaction did to an outbox's rows.
3. Create calls from `uses` with the steps above. **Done.** `newUses` compares the rows of `uses` before and after, so `missing` and `demand` aren't separate views. A finite query reads inputs up to its position and holds no copy of them.

Recompute everything in the local engine. Its job is to define the right answer that an incremental engine must match.

#### A queued call runs only while something needs it

If someone deletes a trace before `Analyze` starts, the engine shouldn't pay for the analysis. A queued call can start only while an installed query, a running finite query or a waiting parent needs it. Otherwise it stays `Queued` in the history, and a wait for an insert doesn't wait for it. If something needs the same key again, the call runs then.

LocalPipelineEngine checks this when a free slot looks for work, and again before starting a call if anything changed in between. It reads `uses` for every installed query and adds the calls that running queries and unfinished parents wait for. A call that has started keeps running, and a call between attempts still retries.

### What LocalPipelineEngine implements

[`Database`](packages/sdk/src/internal/database.ts) has one implementation. It [compiles each query to SQL](packages/sdk/src/internal/sqlite/query.ts) and installs views as SQLite views. The tests keep a [TypeScript evaluator](packages/sdk/test/evaluate.ts) that defines the right answer. A [property test](packages/sdk/test/SqlQuery.test.ts) checks that SQLite gives the same rows or fails for the same reason. The two can differ in the last digits of a sum and in how they order text outside the Basic Multilingual Plane.

| Part of the interface | LocalPipelineEngine |
| --- | --- |
| Transactions, lost replies, separate errors | Implemented. |
| Tables | Implemented. Each inbox, function and outbox has its own tables. Each holds rows as JSON under their keys. |
| Writes and reads by key, queries for lookups | Implemented. A step writes only the rows it changed. A query reads whole tables, with no index. |
| Conflict detection | Not yet. One engine writes to a store, and an in-process lock orders its steps. |
| Retry times as stored rows | Implemented. Each call and delivery stores when it can next start. Reopening sets the time again, so the full delay restarts. |
| Installed views | Implemented by recomputing. A transaction that writes to a pipeline's tables evaluates all its views again, which reads every input and recorded answer. The views include the `uses` of every call. |
| Change notifications | A transaction notifies subscribers in the same process through Effect's `Reactivity`. Writes from another process go unnoticed. The engine wakes its own waiters. |

### Tractorbeam's database already has these operations

Keep the interface to what [Constellation #3355](https://github.com/tractorbeamai/constellation/pull/3355) can serve directly:

| Interface | `packages/database/src/database.ts` in #3355 |
| --- | --- |
| `define` | `put` on a connection |
| `transaction`, `Conflict` | `commit`, which fails with `Conflict` on a serialization failure |
| `get`, `delete` | The same names on its `Transaction` |
| `put` | `insert` for a new key, `replace` for an existing one |
| `query` | `query` on a closed operator. It returns a Z-set, so expand weights into rows. |
| `subscribe` | `subscribe` with `from`, which resumes at a commit |

A #3355 engine should implement `PipelineEngine` directly, lower queries to operators and let the database maintain them. Extend Rust only for a guarantee that needs the database's transaction or publication boundary and makes sense without Tractorbeam. Paths starting with `src/` or `tests/` below are relative to `crates/database` in that branch.

### Conditional commits can use the existing transaction model

Inside a private transaction, `tx.query` reads defined tables, including the transaction's own writes, and never dispatches workers.

`Database.transaction` supplies one `Transaction` for the eligibility check and both writes. `Eligible` combines live demand, unclaimed identity and available capacity. The [claim example](packages/sdk/test/AnalyticsPipeline.test.ts) checks the exact pair: separate matches for the call and slot cannot authorize a claim.

```ts
const claim = Effect.fn("claim")(function* (callId: string, slotId: string, attemptId: string) {
  const tx = yield* Database.Transaction;
  const [eligible] = yield* tx.query(
    Query.from(Eligible)
      .where((e) => and(eq(e.callId, callId), eq(e.slotId, slotId)))
      .select((e) => ({ callId: e.callId })),
  );
  if (!eligible) return yield* Effect.fail({ _tag: "Ineligible" as const });
  yield* tx.put(Claims, { callId, attemptId });
  yield* tx.put(Reservations, { slotId, attemptId });
  return attemptId;
}, Database.transaction);
```

Start with the existing local Effect binding. `packages/database/src/database.ts:96–125,604–633` supplies `Transaction` inside `Connection.commit`. The adapter can query the guard and insert both rows there. The Node binding (`crates/database-node/src/database.rs:1460–1479`) runs a local callback; only trusted adapter code belongs in it. The binding exposes keyed row operations, so arbitrary signed Z-set writes still need a mapping. If a remote deployment needs one round trip, expose the same guarded mutation as one generic database request. Keep `eligible`, claims and reservations in the compiled Tractorbeam graph.

`Connection::commit` (`src/commit.rs:31–53`) accepts a Rust transaction body. `Transaction::query` (`src/output_type.rs:1163–1177`) records reads and `Transaction::write` (`src/table.rs:790–796`) stages Z-sets. `src/transaction.rs:375–395` validates ranges, including insertions into a previously empty range. A blind append skips validation. `tests/workflows/constraints.rs:352–374` exercises two writers observing the same missing key. The adapter still needs to bind the operator and table references, reject eventual state in guards and enforce the principal's write permissions.

`Ineligible` means no positive witness. If another writer invalidates the transaction's reads, reconsider at a fresh snapshot. Dispatch only after the transaction succeeds. Resolve an uncertain response by checking the stable identity before attempting more work. Never retry external effects inside a transaction.

### Snapshot and subscribe maintain state

`snapshot(view)` returns rows and an opaque cursor from one read. `subscribe(view, after)` returns net deltas. `src/sessions.rs:170–185` sums changes; `src/client.rs:303–344` can reconstruct the difference between two results. The reopen case in `tests/workflows/storage.rs:342–378` expects one combined delta across many commits. Use this for mirrors and candidate discovery.

The live `ReadPoint` tracks commit and refresh time (`src/sessions.rs:87–93`), while `Subscription::offset` exposes only a commit and reconnect sets `refreshed: None` (`src/client.rs:82–86,151–164`). An eventual view can refresh twice at one commit. Round-trip the full read position, scoped to the query, branch, revision and authorized reader. Return `InvalidCursor` if it cannot be reconstructed. A mirror can explicitly reconcile against a fresh snapshot.

### Record occurrences before they can cancel

For an insertion followed by a retraction between polls, a net subscription correctly returns zero. For event delivery, write two immutable rows with different IDs and positions, each carrying its signed payload. Both remain visible in a snapshot. The subscription wakes the consumer; ordered reads from retained rows drive recovery. Advance a per-partition checkpoint only through a contiguous published prefix and commit the obligations with it. Retain rows until every required consumer has advanced. Session pins expire (`src/sessions.rs:38–46`); they are not durable consumer acknowledgments.

This works when Tractorbeam controls the original write. For every transition of an arbitrary derived view, a downstream consumer cannot reconstruct canceled changes. TODO: verify an authorized per-commit reader for strong views (`src/store/log.rs:155–181` stores their deltas). For eventual views, investigate capture at refresh publication or require an explicit upstream event relation. Never promise a transition per input commit if the circuit itself coalesces those inputs.

## Distributed recovery and isolation tests

Run these cases against deployments that claim distributed recovery and isolation. The [connector tests](packages/sdk/test/Connectors.test.ts) exercise local handlers only.

- Crash before and after each commit. Redeliver an input and resume a snapshot subscription at the boundary. Observe one accepted occurrence and no missing or duplicated output.
- Race two claims on the final slot. Expire the winner, reassign it, then deliver the old completion. Only the current owner may advance state.
- Lose a destination acknowledgment, append a deletion event, then deploy a new graph. Recover the original delivery with its original identity and payload. A retry may reach the destination twice.
- Replay an edit and a distinct edit of the same issue. Reuse the first recorded result only within its authorized scope. Revoke access between selection and dispatch and verify the engine denies the stale request.
