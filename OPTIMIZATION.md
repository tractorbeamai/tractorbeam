# Planning expensive continuous queries

At 10 completed traces per second, one extra inference per trace means 864,000 more model inputs per day. A user deciding whether to deploy [TraceMining](examples/trace-mining/src/TraceMining.ts) needs to know which stages drive that cost and how the bill changes if they add another consumer.

LocalPipelineEngine evaluates snapshots, shares function work by key and publishes changes. It does not estimate costs, optimize inference or maintain an incremental top-k index. The opportunities below describe a target for physical planners. See [ENGINE.md](ENGINE.md) for the execution contract.

## Where the work goes

| Property | Opportunity | Example or constraint |
| --- | --- | --- |
| Independent detectors | Parallel execution | Run the three detectors together when latency matters. |
| Identical model inputs | Reuse attention keys and values (KV) | Prefill the transcript once for compatible requests, then branch on the question. Each detector still has its own answer. |
| Expensive predicates | Cost-based predicate ordering | Compare parallel work with short-circuiting. Only skip work if that preserves failure and missing-row semantics. |
| Cheap relational filters | Predicate pushdown | Reject short traces before inference and low-severity findings before diagnosis. |
| Repeated function inputs | Memoization and shared in-flight invocations | Embed a label once per function key, even across models and tools. |
| Variable-length LLM output | Relational fan-out | Estimate the distribution of findings per trace before sizing downstream batches. |
| Different inference workloads | Heterogeneous workers | Compare API calls on serverless workers with compatible batches on serverless GPUs. |
| Multiple consumers | Shared computation | Dashboard and search share diagnosis. Only search needs embeddings. |
| Reusable queries | Share common subplans | Compare inlining a TypeScript query with maintaining a private arrangement for several consumers. Neither choice publishes a view or extends a function's memo lifetime. |
| Unused columns | Prune expensive projections | A downstream count may ignore an embedding, but a pending or failed embedding can withhold the row. Skip the call only if row membership, multiplicity and observable execution facts are preserved. |
| Selective joins and limits | Delay inference | Consider joining or taking the top 20 before inference. Prove that missing results cannot change the winners, ordering or retractions before moving the call. |
| Continuous ingestion | Incremental maintenance | Lower a DataFusion logical plan to a DBSP circuit that updates affected groups. Keep clocks, scheduling and external calls outside the circuit. |
| Changing rankings | Incremental top-k and retractions | Keep candidates below the cutoff so a displaced winner has a replacement. Use the full group key to break ties. |
| Failed inference | Durable retries | Estimate extra attempts separately from new demand. The local retry budget follows each invocation across executions. |

## Estimate demand before pricing it

Start with registered views and outboxes, plus the requested query for a finite run. Reading a snapshot, subscribing or inspecting execution history adds no inference demand. Estimate each root's marginal cost against the others. A registered embedding view still costs money when its last reader disconnects. Optimizers may discard private indexes or recompute intermediates, but must honor that maintenance promise.

This example covers **both outboxes**. These are hypothetical rates, independent of the offline fixtures. Assume unique inputs except for embeddings, no failures and all three detectors evaluated. The 15% is the measured or assumed fraction passing their combined predicate. Detector outcomes can overlap.

| Stage                          | Inputs/day | Model inputs/day |
| ------------------------------ | ---------: | ---------------: |
| Ingest                         |    864,000 |                0 |
| Cheap filter, 40% pass         |    864,000 |                0 |
| Three detectors                |    345,600 |        1,036,800 |
| Semantic filter, 15% pass      |    345,600 |                0 |
| Understand task                |     51,840 |           51,840 |
| Extract failures               |     51,840 |           51,840 |
| Unnest, 2.5 findings per trace |     51,840 |                0 |
| Severity filter, 60% pass      |    129,600 |                0 |
| Diagnose                       |     77,760 |           77,760 |
| Canonicalize                   |     77,760 |           77,760 |
| Embed, 99% memo hits           |     77,760 |             ≈778 |

That gives about 1,296,778 model inputs per day. Batching can reduce physical requests without changing the number of answers. KV reuse can reduce prefill work without changing either count. A top-20 dashboard still considers every qualifying group.

## What an explain plan should answer

1. **Logical plan:** Which relations and function calls does this query demand? Show shared subplans once. Distinguish the cost of a standalone query from its marginal cost alongside deployed outboxes.
2. **Physical plan:** Which implementation, placement, batch size and reuse strategy would the engine choose? For each stage show rows/sec, pass rate or fan-out, distinct keys, memo misses, physical requests, input and output tokens, estimated dollars/day and GPU demand. Label assumptions and unknowns. Separate initial backfill from steady state.
3. **Execution statistics:** Compare estimates with observed counts, retries, queue delay, latency, tokens, GPU time and spend over a stated interval. Use the differences to calibrate the next estimate.

Possible syntax, **not implemented**:

```ts
const estimate =
  yield *
  pipeline.explain(TopFailures, {
    inputs: { Traces: { rowsPerSecond: 10 } },
  });
```

This query alone excludes search embeddings. Explaining it should never dispatch inference. An explicit sampling run could measure unknown selectivities under a user-approved budget. Warn when an aggregate feeds a growing collection into an expensive function: each new member can invalidate the entire memo key.

For API pricing, multiply uncached input, cached input and generated tokens by their respective rates. For GPUs, model prefill and decode throughput at the proposed batch sizes, capacity headroom, cold starts and billed idle time. Report ranges when prices or workload statistics are uncertain. Keep these details out of the portable query.

## Separate answer reuse, batching and prefix reuse

An AI function is a curated [Fn](packages/sdk/src/internal/fn.ts). Its `_tag` identifies the kind of function, `config` holds static data, and `input` describes the argument to each call. [Ai.generateObject](packages/sdk/src/Ai.ts) captures literal text and ordered input paths in `config`. An empty path means the whole input. Engines can run unfamiliar functions through the ordinary worker. A tag alone cannot establish that a replacement implementation preserves behavior.

The planner can predict prefix sharing from the registered plan: the three detectors use the same transcript expression and leading text, then ask different questions. At execution time, even different transcripts may begin with identical system instructions, tool definitions and repository context. Compare actual token prefixes within compatible cache scopes. A static match neither guarantees reuse nor limits which requests can share a prefix.

| Reuse | What is shared | Condition |
| --- | --- | --- |
| Logical memoization | A pending invocation or retained answer | Same function and memo key. The default includes the whole input and the curated function's tag and configuration. `key: "input"` or a field list explicitly omits the tag and configuration, so a prompt edit can reuse an older answer. |
| Physical batching | An execution | The implementation can process the inputs together under its batch and resource limits. Each input keeps its own outcome and retry budget. |
| Prefix reuse | Attention state for leading tokens | The rendered token prefix and execution context are compatible. Each detector still produces a separate answer. |

- TODO: Represent model and decoding choices that affect the answer. A change to a provider Layer alone does not change a memo key.
- TODO: Match that description to implementation capabilities on the worker Layer. Check model revision, tokenizer, rendered token prefix, provider cache isolation and tenant boundaries before sharing KV. Keep credentials and raw transcripts out of explain output.
- TODO: Compare the baseline and optimized plans against the same recorded answers, including terminal failures, duplicates and retractions. Sharing prefixes must never merge distinct function identities. Changing prompts or substituting a cheaper model requires a separate quality decision.

References: [DocETL extraction and unnest](https://github.com/ucbepic/docetl-examples/blob/39fa00805c7d121af283a918e44a51473cf04731/iclr-reviews/review_analysis.yaml), [Quail detectors](https://github.com/fsdatalab/quail-examples/blob/ea95bfa3ee2359f5510c3ec658fe9e0da58aad28/autofa-failure-tagging/queries/discover_detectors.sql), [physical planning](https://fsdatalab.github.io/quail/docs/contributing/query-planning) and [estimated versus actual work](https://fsdatalab.github.io/quail/docs/user-guide/results).
