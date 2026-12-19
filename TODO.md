# SDK priorities

## Make pipeline results trustworthy

- [x] [P0] Create the [flagship agent analytics example](examples/TraceMining.ts) to show how continuous queries share expensive inference.
- [x] [P0] Add typed array expansion and deterministic top-k queries to rank recurring failures as traces arrive.
- [x] [P0] Enforce local retries and timeouts so transient failures have a bounded recovery path.
- [x] [P0] Expose `Option<Result<Success, Error>>` and call status to distinguish typed failures, unknown outcomes and successful results.
- [x] [P0] Project failed inputs and errors from engine records so users can inspect missing rows without maintaining a dead-letter queue.
- [x] [P0] Return one `Result` per batch input so users can distinguish individual failures from a failed request or malformed reply.
- [x] [P0] Track retries per logical call so regrouping failed inputs preserves their budgets and skips successful siblings.
- [x] [P0] Expose logical calls, attempts and physical calls as queryable history so users can trace missing results and retries.
- [x] [P0] Show analysis coverage in the flagship example so failed inference cannot masquerade as improved agent reliability.

## Drive execution from materialized demand (B1)

- [ ] [P0] Settle the names and guarantees of `ingest`, `snapshot`, `subscribe`, `evaluate` and the derived `collect` so callers know which operations wait for work.
- [ ] [P0] Document pending computation as a valid snapshot state so readers can distinguish incremental publication from finite evaluation.
- [ ] [P0] Lower `Fn.call` into demand relations and successful outcome lookups so queries share memo keys, preserve duplicate rows and drive chained calls.
- [ ] [P0] Define the internal execution relations and schemas so users can inspect queued, running and retrying calls during inference.
- [ ] [P0] Identify the writes that must commit together before deciding whether a separate `ExecutionStorage` service earns its place.
- [ ] [P0] Materialize demand in memory and SQLite. Recompute relations from scratch on each transition to keep reference semantics clear, even when that costs more.
- [ ] [P0] Acknowledge deduplicated inbox writes without waiting for inference or delivery so long calls cannot block ingestion.
- [ ] [P0] Test both engines against the same generated workloads to catch differences in completion order, partial failures, retries and recovery.

## Explain work and cost

- [ ] [P1] Explain logical dependencies and shared calls without executing them so users can preview an expensive `collect`.
- [ ] [P1] Report actual attempts, memo hits, latency and token usage so users can identify expensive stages.
- [ ] [P1] Make AI functions logically inspectable so planners can recognize shared prompt prefixes and compatible implementations.
- [ ] [P1] Estimate [physical plan costs](OPTIMIZATION.md) so users can compare steady-state spend, GPU demand and backfill costs before deployment.

## Make pipeline changes safe

- [ ] [P1] Preview schema incompatibilities and affected calls before changing a running pipeline so users can choose a backfill policy.
- [ ] [P1] Recompute only affected work so a prompt change preserves unrelated results and completed deliveries.

## Recover work and keep pipelines moving

- [ ] [P1] Recover unfinished demand and reuse completed calls after a restart so unrelated work never has to finish first.
- [ ] [P1] Let independent calls progress during retries so one slow provider cannot stall the pipeline.
- [ ] [P1] Retry pending outbox deliveries without another append so the last update reaches its destination.
- [ ] [P1] Exercise resource admission end to end and reject unsupported requirements so users can rely on declared limits.

## Connect real data and onboard users

- [ ] [P1] Run the flagship with live inference, persistent state and a real destination so users can adapt it to their own traces.
- [ ] [P1] Support direct TypeScript ingestion, webhooks and OTLP so applications can submit completed traces with minimal setup.
- [ ] [P1] Connect Postgres and Parquet object storage so users can read and publish data where it already lives.
- [ ] [P2] Publish installable packages and a tested starter so a new user can get a useful result in five minutes.
- [ ] [P2] Document Effect Vitest and authenticated remote workers so teams can move from local tests to deployment.

## Deprioritized

- Custom scheduler APIs and more resource abstractions
- Nested durable function calls
- Service and Layer redesigns
- General-purpose stateful operators and temporal joins
- Additional engine implementations and SQLite performance tuning
- Broad SQL parity, including ordered collection aggregates and deterministic sampling until a workload needs them
