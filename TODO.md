# SDK priorities

## Run inference on real traces

- [ ] [P1] Run the [flagship](examples/trace-mining/TraceMining.ts) with live inference, persistent state and a real destination so users can adapt it to their own traces.
- [ ] [P1] Support direct TypeScript ingestion, webhooks and OTLP so applications can submit completed traces with minimal setup.

## Explain work and measure cost

- [ ] [P1] Explain logical dependencies and shared calls without executing them so users can preview an expensive query. Distinguish calls visible in the plan from children discovered at runtime.
- [ ] [P1] Report actual attempts, memo hits, latency and token usage so users can identify expensive stages.

## Verify worker behavior

- [ ] [P1] Test Effect runtimes, layers and request resolvers across warm and cold workers so replay can recover from recorded outcomes without retaining fibers or mixing evaluations.
- [ ] [P1] Exercise resource admission end to end and reject unsupported requirements so users can rely on declared limits.

## Make pipeline changes safe

- [ ] [P1] Preview schema incompatibilities and affected calls before changing a running pipeline so users can choose a backfill policy.
- [ ] [P1] Recompute only affected work so a prompt change preserves unrelated results and completed deliveries.

## Keep examples and documentation usable

- [ ] [P1] Move incidental SDK and engine fixtures into their owning test packages so teaching examples can change independently. Keep intentional example coverage in E2E.
- [ ] [P1] Document direct child calls, `Fn.all`, `dependencies` and suspension in the [Fn reference](docs/reference/fn.md) so users know when replay can repeat side effects and when retries consume attempts.
- [ ] [P1] Align the [SDK capability table](docs/README.md#what-works-today) with the [worker limits](docs/reference/worker.md#current-limits) so users can rely on timeout and retry behavior across deployments.
- [ ] [P1] Add a reference for [Ai](packages/sdk/src/Ai.ts) so users can declare inspectable prompts and understand how prompt changes affect memoization.
- [ ] [P2] Publish installable packages and a tested starter so a new user can get a useful result in five minutes.
- [ ] [P2] Document Effect Vitest and authenticated remote workers so teams can move from local tests to deployment.

## Plan deployment costs and connect existing stores

- [ ] [P2] Estimate [physical plan costs](OPTIMIZATION.md) so users can compare steady-state spend, GPU demand and backfill costs before deployment.
- [ ] [P2] Connect Postgres and Parquet object storage so users can read and publish data where it already lives.

## Deprioritized

- Custom scheduler APIs and more resource abstractions
- Service and Layer redesigns
- General-purpose stateful operators and temporal joins
- Additional engine implementations and SQLite performance tuning
- Broad SQL parity, including ordered collection aggregates and deterministic sampling until a workload needs them

# Completed

## Make pipeline results trustworthy

- [x] [P0] Create the [flagship agent analytics example](examples/trace-mining/TraceMining.ts) to show how continuous queries share expensive inference.
- [x] [P0] Add typed array expansion and deterministic top-k queries to rank recurring failures as traces arrive.
- [x] [P0] Enforce local retries and timeouts so transient failures have a bounded recovery path.
- [x] [P0] Expose `Option<Result<Success, Error>>` and call status to distinguish typed failures, unknown outcomes and successful results.
- [x] [P0] Project failed inputs and errors from engine records so users can inspect missing rows without maintaining a dead-letter queue.
- [x] [P0] Return one `Result` per batch input so users can distinguish individual failures from a failed request or malformed reply.
- [x] [P0] Track retries per logical call so regrouping failed inputs preserves their budgets and skips successful siblings.
- [x] [P0] Expose logical calls, attempts and physical calls as queryable history so users can trace missing results and retries.
- [x] [P0] Show analysis coverage in the flagship example so failed inference cannot masquerade as improved agent reliability.

## Drive execution from materialized demand

- [x] [P0] Define `send`, `snapshot`, `subscribe` and `query` so callers know which operations wait for work.
- [x] [P0] Document pending computation as a valid snapshot state so readers can distinguish incremental publication from finite evaluation.
- [x] [P0] Lower `Fn.call` into demand relations and successful outcome lookups so queries share memo keys, preserve duplicate rows and drive chained calls.
- [x] [P0] Define the internal execution relations and schemas so users can inspect queued, running and retrying calls during inference.
- [x] [P0] Identify the writes that must commit together before deciding whether a separate `ExecutionStorage` service earns its place.
- [x] [P0] Materialize demand in memory and SQLite. Recompute relations from scratch on each transition to keep reference semantics clear, even when that costs more.
- [x] [P0] Acknowledge deduplicated inbox writes without waiting for inference or delivery so long calls cannot block ingestion.
- [x] [P0] Generate overlapping input, finite evaluation, replay and delivery workloads on both engines to check sharing and snapshot consistency.
- [x] [P0] Vary batch sizes and per-input failure counts to check both engines against the same attempt budgets.

## Simplify execution

- [x] [P0] Publish every execution fact through one commit path so installed history and direct reads agree.
- [x] [P0] Share calls between finite and continuous demand while keeping finite inputs fixed and results private.
- [x] [P0] Remove the separate in-flight index and finite persistence path so each call has one owner.
- [x] [P0] Give retry accounting one owner so the status and remaining budget cannot disagree.
- [x] [P0] Offer one query operation with a wait option so callers can choose rows or a handle without changing execution semantics.
- [x] [P0] Bound receipt waiting to work through the accepted input so a producer can finish without waiting for unrelated future inputs.

## Make inference and nested calls inspectable

- [x] [P1] Describe the shared transcript and each detector's question in the logical plan so planners can identify possible prefix reuse without running handlers.
- [x] [P1] Support [direct calls inside `Effect.fn`](ENGINE.md#call-functions-directly-from-replayable-handlers) so users can branch on results without binding clients or duplicating declarations.
- [x] [P1] Expose child dependencies and record attempt numbers so users can distinguish a resumed invocation from a retry.

## Recover work and keep pipelines moving

- [x] [P1] Recover unfinished demand and reuse completed calls after a restart so unrelated work never has to finish first.
- [x] [P1] Let independent calls progress during retries so one slow provider cannot stall the pipeline.
- [x] [P1] Retry pending outbox deliveries without another append so the last update reaches its destination.
