# Engine contract

Tractorbeam runs on top of the database. Its compiler defines the relations for demand, outcomes, claims and deliveries. Its runtime admits work and dispatches TypeScript workers. The production design uses Rust to maintain the operator graph and commit transactions without interpreting what a call means. Connectors define delivery, ordering and replay policies.

## Module boundaries

Public modules correspond to concepts users think about. Internal modules correspond to invariants that multiple implementations must preserve.

[Connection](packages/sdk/src/Connection.ts) names a client. [Inbox](packages/sdk/src/Inbox.ts) defines webhook deliveries and how they enter a pipeline. The [scheduler](packages/sdk/src/scheduling/Scheduler.ts) proposes groups of calls. Its finite harness and RPC workers use the [same executor](packages/sdk/src/internal/procedure.ts) to validate a batch, supply one execution context and check that each input has one output on success.

## Run the same pipeline on SQLite

With Node 26, run `pnpm install` and `pnpm demo` for an in-memory database. Run `pnpm demo analytics.db` twice to reopen a file. The [demo](examples/Demo.ts) prints the same analysis both times. Only the first run sends the delivery.

[LocalEngine](packages/engine/src/LocalEngine.ts) interprets declared view and outbox queries over full snapshots in TypeScript. [SqlDatabase](packages/engine/src/SqlDatabase.ts) uses Effect's generic `SqlClient` for transactions and versioned relation storage. Only the application chooses SQLite. Subscriptions poll for net differences. The toy keeps every version and accepts plain data, byte arrays and bigints.

Use one writer per pipeline and revision. A different revision starts empty. Functions run serially outside SQL transactions and may repeat after a crash before commit. The local engine ignores `Fn` timeout and retry settings. It records every typed failure as terminal, including a transient rate limit. A hanging function blocks ingestion.

The engine commits the inbox receipt, inputs, outcomes, query results and pending deliveries together. On the next append, even a duplicate, it retries outstanding deliveries before accepting work. It records each dispatch before sending, keeping the delivery ID and incrementing the attempt. Destinations must deduplicate. There is no background dispatcher, lease recovery, multi-item batching or incremental evaluation.

## Every circuit operator must commute with delay

[DBSP §2.2.1, Definition 2.6](https://www.vldb.org/pvldb/vol16/p1601-budiu.pdf#page=3) imposes time invariance (TI): “DBSP only uses TI operators.” For a circuit operator `S`, require `S(delay(inputs)) = delay(S(inputs))`. Prepend one zero step to **all** input streams together. The output must gain exactly one leading zero step, with every subsequent row and signed weight unchanged. Delay moves a record without rewriting its fields. An operator that stamps rows with its current step fails this test. An operator that copies an input timestamp can pass it.

Tractorbeam also requires **snapshot equivalence** for ordinary queries. At a fixed plan revision, equal snapshots of all declared and compiler-supplied input relations must produce equal result Z-sets. TI alone permits memory: a one-step delay is TI but can return different previous values for identical current inputs. A snapshot query must also respect TI at startup. If it produces a row on empty input, supply an explicit initialization input rather than synthesizing a row on step zero.

The test applies to the compiled circuit. Workers, clocks, networks and delivery attempts live outside it. When their observations affect a query, persist those facts as inputs. Replay reads the recorded facts. Calling a model again is a new observation, even with the same prompt.

### How each abstraction crosses the boundary

| Abstraction | Circuit inputs and obligations |
| --- | --- |
| [Pipeline](packages/sdk/src/Pipeline.ts), [View](packages/sdk/src/View.ts), [Query](packages/sdk/src/Query.ts) | Fix the plan and literals at deployment. A view names a query. `latestBy` needs an explicit total order within each group, including ties. Worker completion order cannot break a tie. |
| [Inbox](packages/sdk/src/Inbox.ts), [Connection](packages/sdk/src/Connection.ts) | Ingress records bytes, scoped identity and receipt offset. Bind credentials and clients outside the circuit. The [GitHub fetch](packages/github/src/GitHub.ts#L62) records a separate observation; a webhook cannot reconstruct what the API returned later. |
| [Fn.call](packages/sdk/src/Fn.ts), [Execution](packages/sdk/src/Execution.ts) | Compile demand and join the recorded outcome. Pending, failure and success depend on input facts. Never invoke `run`, consult a process cache or allocate a fresh ID while evaluating a query. |
| [Scheduler](packages/sdk/src/scheduling/Scheduler.ts), [Resource](packages/sdk/src/scheduling/Resource.ts) | Keep proposals outside by default. A relational policy needs explicit capacity, ordered consumption and clock inputs. Delay the clock stream too. Commit accepted claims and reservations before dispatch. |
| [Outbox](packages/sdk/src/Outbox.ts) | `stream()` and `materialize()` select output handling. Neither turns circuit ticks into queryable rows. Commit obligations at a defined boundary. Use immutable occurrence inputs when every event matters; a net frame can omit canceled changes. |

For each lowering, test both laws independently. Shift the recorded inputs together and compare every output step. Then compare the integrated output with a fresh evaluation at each snapshot, including after a retraction. A fresh evaluation must never dispatch work.

## What the backend must guarantee

1. **Transactional commits.** Persist an accepted [webhook envelope](packages/sdk/src/Inbox.ts#L15) and its scoped deduplication identity before acknowledging receipt. For a pull, commit the page with the cursor that advances past it. Separately, commit the consumer checkpoint and corresponding [outbox deliveries](packages/sdk/src/Outbox.ts#L9) together. Otherwise a crash can lose an acknowledged input or advance past an undelivered change. No transaction spans a worker's network call.

2. **Stable identities.** Allocate a UUIDv4 per logical call and another per physical invocation. Preserve logical IDs across retries and regrouping, in input order. Retiring a call ends its identity even if its memo key returns. [GitHub's refresh input](packages/github/src/GitHub.ts#L57) distinguishes edits to one issue by delivery ID. [The local scheduler's array positions](packages/sdk/src/scheduling/Scheduler.ts#L12) cannot identify work across restarts. Keep optional result reuse separate from delivery identity.

3. **Atomic work claims.** Recheck eligibility and reserve work and shared capacity together. Reject stale completions after reassignment. Two [scheduler proposals](packages/sdk/src/scheduling/Scheduler.ts#L33) can each observe the last [available slot](packages/sdk/src/scheduling/Resource.ts#L33). Only one may acquire it. A lease cannot prevent a stale worker from contacting a destination, so the adapter still needs destination-side deduplication or fencing.

4. **Durable execution records.** Retain attempts, terminal [function outcomes](packages/sdk/src/Fn.ts#L68), pending deliveries and receipts through recovery and deployment cutover. A typed failure must remain distinguishable from missing work. A [GitHub fetch](packages/github/src/GitHub.ts#L62) can return different data on replay. A lost acknowledgment leaves an uncertain delivery to retry under the same ID. Retracting the originating row cannot erase that obligation. Define retention against supported replay points before compacting history.

5. **Logical time and progress.** Expose a consistent snapshot and resume net changes from it without gaps or double counting. A frame can span commits but must preserve signed weights and never expose half of [a committed update](packages/sdk/test/Connectors.test.ts#L68). To preserve every event boundary, store each occurrence as a distinct row. [GitHub's latestBy](packages/github/src/GitHub.ts#L73) orders notifications by receipt offset, independently of worker completion order or provider revision.

6. **Safe feedback.** Let committed claims, results and receipts affect subsequent scheduling decisions. A [reservation](packages/sdk/src/scheduling/Scheduler.ts#L36) may make its own proposal ineligible by consuming the last slot. Removing the proposal must not undo the reservation. Likewise a successful receipt can remove outstanding demand without deleting the receipt. Require a logical delay across execution feedback, even if ordinary queries reach a fixed point within one step.

7. **Isolation and authorization.** Scope reads, claims, writes and result reuse to authorized pipeline and connection identities. Check access at execution as well as plan construction. Two [named connections](packages/sdk/src/Connection.ts) can share a client type without sharing inbox bytes or cached responses. The [worker layer](packages/sdk/src/Worker.ts) checks dependencies at compile time; it cannot authorize a runtime request.

## Where the contracts belong

The [engine](packages/engine/src/Engine.ts) follows Effect v4's `WorkflowEngine.Encoded` and `makeUnsafe` split. It owns demand and completion. A [worker](packages/sdk/src/Worker.ts) exposes an Effect `RpcGroup` and its handler layer. `Worker.from(pipeline)` includes all functions and outboxes. `Worker.make(EmbedTrace)` hosts just the embedding function. Procedure names must be unique within a worker. The layer requires only the selected implementations, without an engine, database or inbox.

## Placement stays in the engine

The engine forms a physical batch, reserves capacity and records the ordered mapping to logical calls before dispatch. An assignment names one physical attempt. Reuse its identity on a transport retry. Give a replacement assignment a fresh identity and reject stale completions. A worker needs the inputs and its own dependencies. It never needs the pending relation, the query plan or the optimization policy.

Each [procedure](packages/sdk/src/internal/procedure.ts) accepts a nonempty batch and an [execution context](packages/sdk/src/Execution.ts). HTTP push uses `RpcServer`. An outbound worker can decode the same payload after acquiring work and call the same handler. The [test](packages/sdk/test/WorkerRpc.test.ts) exercises HTTP serialization in process and the decoded handler, without a lease service. The local engine sends singleton assignments via Effect's in-memory RPC transport. A declared function failure is a result. Invalid assignments and malformed replies cannot become memoized results.

TODO: Keep per-call retry budgets in the engine when regrouping inputs. The example's `attempt` describes the physical invocation only. Specify how to report partial success before adding per-item retries. Verify assignment identity and authorization independently of RPC request IDs. Effect Cluster's persisted reply keys are a useful reference, but entity sharding would constrain placement before the scheduler compares available workers.

## The database owns the operator graph and storage

Keep [Constellation #3355](https://github.com/tractorbeamai/constellation/pull/3355)'s `crates/database` as the execution substrate. The SDK boundary can change without replacing the Rust graph, circuit, Z-sets or SlateDB store. These are integration targets, not guarantees the branch already implements.

- Lower symbolic queries into `algebra/operator.rs`. Let `circuit.rs` maintain traces and compute signed steps over `zset.rs`. Never run a TypeScript handler inside a retriable `commit.rs` transaction.
- `subscriptions.rs` shares output streams. `store/refreshes.rs` can publish two refreshes at the same as-of commit. A snapshot's resume token must bind the stream and refresh position, not just the branch head. Resume strictly after that position or fail if history has expired.
- Keep `transaction.rs` and `store/mod.rs` responsible for validation, ordering and SlateDB recovery. The progress that must commit with an obligation is the outbox consumer's own checkpoint. The underlying view can refresh independently if its changes remain replayable until consumed.
- Retire #3355's Actions, `CallAction`, dedicated call discovery and branch-shared result cache. Tractorbeam owns the schemas, lifetime and access policy for ordinary outcome and receipt tables. Authorize reuse before grouping consumers. Equal input values alone do not grant access to another connection's results.

## Fn maps values to values and preserves multiplicity

Within an authorized pipeline, [Fn](packages/sdk/src/Fn.ts) prefixes the result of `key(input)` with the function ID. The default is `[functionId, input]`. Equal keys share one logical call, including work in flight. The scheduler can choose any representative input. Different functions never share a call or outcome, even when their projections match. TODO: let callers explicitly reuse a common child function through durable nested calls.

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

### Memo controls reuse after demand ends

`memo` applies equally to default and custom keys. With `memo: true` (the default), the engine retains an outcome for reuse when demand returns. With `memo: false`, it shares work only for the current lifetime of the key.

At weight 3 → 2, retract one output copy and keep the outcome. At zero, the join removes all output. For `memo: false`, retire the current outcome and invalidate any active claim in a transaction that verifies demand is still absent. Preserve historical records for recovery. If demand returns before retirement commits, the same execution can continue. A fresh execution gets a new ID. Accept a completion only for the current execution and attempt, even if the same key is demanded again.

- A `key` projection must be deterministic and designate interchangeable inputs. TODO: compile the expression or persist the key assignment as input. Warn at deployment when an implementation changes without a corresponding key change.
- `batch` groups independent computations for transport. A handler that ranks an item against its batch peers changes the question when a retry regroups the batch. Model a meaningful cohort as one explicit input. TODO: specify per-item outcomes and retries. Output length alone cannot establish independence.

## An outbox records history before scheduling

For [Investigations](examples/Analytics.ts#L88), the connector selects changes to publish. In a single transaction, compare the consumer checkpoint with the expected predecessor, insert each obligation with its immutable signed payload, and advance the checkpoint. A crash before commit replays the frame. A crash after commit finds the advanced checkpoint. An empty frame can still advance progress. A retraction in a later frame is a new fact and cannot delete the original obligation.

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

The runtime reads candidates and proposes batches. In a short transaction it rechecks authorization, live demand or outstanding identity, eligibility, and capacity, then writes claims and reservations. Use authoritative transactional reads here: an eventual view alone can be stale. After commit, workers run outside the transaction. Another transaction checks the attempt token, releases reservations and writes the outcome or receipt. Retryable failures record an attempt and next eligible time without writing a terminal result. The next circuit step sees these writes. There is no recursive `Fix` around external work.

## Three operations at the database boundary

The private [Database port](packages/sdk/src/internal/Database.ts) exposes `commit`, `snapshot` and `subscribe`. The engine maps public queries to relation identifiers. The local adapter replaces complete relations. A #3355 engine should lower queries to operators and let the database maintain them. Extend Rust only for a guarantee that needs the database's transaction or publication boundary and makes sense without Tractorbeam. Paths starting with `src/` or `tests/` below are relative to `crates/database` in that branch.

### Conditional commits can use the existing transaction model

`Database.transaction` supplies one `Transaction` for the eligibility check and both inserts. `Eligible` combines live demand, unclaimed identity and available capacity. Check the exact proposal: finding any eligible job would admit stale work. The [claim example](packages/engine/test/Engine.test.ts) exercises the service boundary with a stub adapter.

```ts
const claim = Effect.fn("claim")(function* (callId: string, slotId: string, attemptId: string) {
  const eligible = yield* Query.from(Eligible)
    .where((e) => and(eq(e.callId, callId), eq(e.slotId, slotId)))
    .exists();
  if (!eligible) return yield* Effect.fail({ _tag: "Ineligible" as const });
  yield* Claims.insert({ callId, attemptId });
  yield* Reservations.insert({ slotId, attemptId });
  return attemptId;
}, Database.transaction);
```

Start with the existing local Effect binding. `packages/database/src/database.ts:96–125,604–633` supplies `Transaction` inside `Connection.commit`. The adapter can query the guard and insert both rows there. The Node binding (`crates/database-node/src/database.rs:1460–1479`) runs a local callback; only trusted adapter code belongs in it. The binding exposes keyed row operations, so arbitrary signed Z-set writes still need a mapping. If a remote deployment needs one round trip, expose the same guarded mutation as one generic database request. Keep `eligible`, claims and reservations in the compiled Tractorbeam graph.

`Connection::commit` (`src/commit.rs:31–53`) accepts a Rust transaction body. `Transaction::query` (`src/output_type.rs:1163–1177`) records reads and `Transaction::write` (`src/table.rs:790–796`) stages Z-sets. `src/transaction.rs:375–395` validates ranges, including insertions into a previously empty range. A blind append skips validation. `tests/workflows/constraints.rs:352–374` exercises two writers observing the same missing key. The adapter still needs to bind the operator and table references, reject eventual state in guards and enforce the principal's write permissions.

`Ineligible` means no positive witness. `SerializationFailure` means another commit invalidated the reads: reconsider at a fresh snapshot. Dispatch only after the transaction succeeds. Resolve an uncertain response by checking the stable identity before attempting more work. Never retry external effects inside a transaction.

### Snapshot and subscribe maintain state

`snapshot(query)` returns rows and an opaque frontier from one read. `subscribe(query, after)` returns net deltas. `src/sessions.rs:170–185` sums changes; `src/client.rs:303–344` can reconstruct the difference between two results. The reopen case in `tests/workflows/storage.rs:342–378` expects one combined delta across many commits. Use this for mirrors and candidate discovery.

The live `ReadPoint` tracks commit and refresh time (`src/sessions.rs:87–93`), while `Subscription::offset` exposes only a commit and reconnect sets `refreshed: None` (`src/client.rs:82–86,151–164`). An eventual view can refresh twice at one commit. Round-trip the full read position, scoped to the query, branch, revision and authorized reader. Return `InvalidFrontier` if it cannot be reconstructed. A mirror can explicitly reconcile against a fresh snapshot.

### Record occurrences before they can cancel

For an insertion followed by a retraction between polls, a net subscription correctly returns zero. For event delivery, write two immutable rows with different IDs and positions, each carrying its signed payload. Both remain visible in a snapshot. The subscription wakes the consumer; ordered reads from retained rows drive recovery. Advance a per-partition checkpoint only through a contiguous published prefix and commit the obligations with it. Retain rows until every required consumer has advanced. Session pins expire (`src/sessions.rs:38–46`); they are not durable consumer acknowledgments.

This works when Tractorbeam controls the original write. For every transition of an arbitrary derived view, a downstream consumer cannot reconstruct canceled changes. TODO: verify an authorized per-commit reader for strong views (`src/store/log.rs:155–181` stores their deltas). For eventual views, investigate capture at refresh publication or require an explicit upstream event relation. Never promise a transition per input commit if the circuit itself coalesces those inputs.

## Backend conformance cases

Run the same cases against each backend. The sketch's [connector tests](packages/sdk/test/Connectors.test.ts) exercise local handlers only.

- Crash before and after each commit. Redeliver an input and resume a snapshot subscription at the boundary. Observe one accepted occurrence and no missing or duplicated output.
- Race two claims on the final slot. Expire the winner, reassign it, then deliver the old completion. Only the current owner may advance state.
- Lose a destination acknowledgment, retract the input, then deploy a new graph. Recover the original delivery with its original identity and payload. A retry may reach the destination twice.
- Replay an edit and a distinct edit of the same issue. Reuse the first recorded result only within its authorized scope. Revoke access between selection and dispatch and verify the engine denies the stale request.
