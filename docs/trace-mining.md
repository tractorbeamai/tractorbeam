# Find recurring failures in agent traces

Your team wants to review every coding session for recurring mistakes. At ten sessions per second, running three detectors on every transcript would send 2,592,000 inputs to a model each day. Which sessions can you skip? What will retries cost? Will a second consumer double the work?

Start with 20 sessions. An agent runs a command twice, gets `command not found` both times and reports “All green”. Count both findings, but rank failure patterns by the number of sessions they affect.

## Run the offline demo

From the repository root with Node 26.15.1 and pnpm installed, run:

```sh
pnpm install
node examples/trace-mining/TraceDemo.ts
```

The [demo](../examples/trace-mining/TraceDemo.ts) runs `LocalPipelineEngine` in memory and sends 20 synthetic transcripts, one every 100 milliseconds. It supplies fixed model responses, so you need no API key. The console stands in for a dashboard and a search index. Watch the changes as traces arrive, then look for `Top failures`:

| Model | Category             | Tool  | Findings | Traces |
| ----- | -------------------- | ----- | -------: | -----: |
| alpha | Ignored tool failure | shell |        8 |      4 |
| beta  | Ignored tool failure | shell |        6 |      3 |

Follow the queries in [TraceMining.ts](../examples/trace-mining/TraceMining.ts) to see why only seven traces appear and how much inference they cost.

## Skip short traces before inference

Each `Traces` inbox row holds a session ID, model, messages and token counts. Start `Candidates` with a filter on data the exporter already has:

```ts
Query.from(Traces).where((t) => gt(t.outputTokens, 1_000));
```

Every fifth trace has only 500 output tokens. The other 16 have 1,500. Filtering here saves four inputs per detector.

## Screen the remaining transcripts

Ask three questions about each transcript. Did the agent repeat a failed action, abandon the task or contradict its tools? Each detector uses [Ai.generateObject](reference/ai.md) to return an object with a boolean `detected` field. Continue the query with:

```ts
.extend((t) => ({
  thrashing: Thrashing.call(t.messages),
  abandoned: Abandonment.call(t.messages),
  hallucination: Hallucination.call(t.messages),
}))
.where((t) => or(t.thrashing.detected, t.abandoned.detected, t.hallucination.detected))
```

The demo sends 16 inputs to each detector. Eight transcripts contain `command not found`. Each triggers two detectors, but the filter keeps the trace only once.

## Extract evidence from each candidate

`Suspicious` asks for the task category and a list of findings. Keep the trace ID and model alongside the answers so you can count sessions later.

```ts
Query.from(Candidates).select((t) => ({
  traceId: t.traceId,
  model: t.model,
  tokens: t.tokens,
  task: UnderstandTask.call(t.messages),
  findings: ExtractFailures.call(t.messages),
}));
```

For `Fix test 18`, the offline model deliberately returns `{}` instead of an object with a `failures` array. The retry policy allows three attempts, including the first. All three fail, so `Suspicious` contains seven rows. A successful answer with an empty array would still produce a row.

## Account for the missing trace

Start from `Candidates`, before the failed call could drop a row. Join each transcript to its extraction history using the function's memo key:

```ts
const extractions = ExtractFailures.logicalCalls;

export const ExtractionCoverage = Query.from(Candidates)
  .leftJoin(extractions, (t, c) => eq(ExtractFailures.memoKey(t.messages), c.memoKey))
  .groupBy(({ right }) => ({ status: right.status }))
  .aggregate(() => ({ traces: count() }));
```

`Extraction coverage` reports seven `succeeded` traces and one `failed` trace. The join counts traces even if several share one call. `FailedExtractions` reads the failed call's input and `InferenceFailed` error from the same history. Reading that history costs no extra extraction.

## Diagnose only serious findings

The model returns three findings per successful trace. In `Failures`, turn each array element into a row and filter by severity before asking for a diagnosis:

```ts
.unnest((t) => ({ failure: t.findings.failures }))
.where((t) => gt(t.failure.severity, 0.5))
.extend((t) => ({ diagnosis: Diagnose.call(t.failure) }))
.extend((t) => ({ label: Canonicalize.call(t.diagnosis.rootCause) }))
```

Of 21 findings, seven describe verbose logging (severity 0.1). The other 14 describe the repeated command (0.8) or the false success claim (1). `Diagnose` receives only the finding, without the trace ID. The same two findings recur across all seven traces, so the engine needs just two diagnoses. `Canonicalize` maps both root causes to `Ignored tool failure`.

## Count affected sessions

Group by model, category and tool. Count every finding, but count each trace ID only once per group:

```ts
Query.from(Failures)
  .groupBy((f) => ({ model: f.model, category: f.category, tool: f.tool }))
  .aggregate((f) => ({ failures: count(), traces: count(distinct(f.traceId)) }));
```

`TopFailures` sorts by affected traces first and keeps up to 20 groups. That's why `alpha` leads with four traces even though it has eight findings. The `Dashboard` outbox delivers changes to this ranking.

## Embed each label once

Only the `Search` outbox needs vectors. Its query uses the category as the entire input:

```ts
Query.from(Failures)
  .extend((f) => ({ embedding: Embed.call(f.category) }))
  .select((f) => f);
```

All 14 rows share one category, so they share one embedding across both models. The dashboard never requests a vector.

## Check the inference cost

Compare the final `Provider inputs` counters with the rows at each stage:

| Function | Inputs | Why |
| --- | --: | --- |
| `Thrashing`, `Abandonment`, `Hallucination` | 48 | 16 transcripts each |
| `UnderstandTask` | 8 | One per candidate |
| `ExtractFailures` | 10 | Seven successes and three attempts for trace 18 |
| `Diagnose` | 2 | Two distinct serious findings |
| `Canonicalize` | 2 | Two distinct root causes |
| `Embed` | 1 | One shared label |

That's **70 language-model inputs and one embedding input**. These counters measure work, not dollars or billed tokens. The token counts on `Traces` describe the original agent sessions. To try real inference, replace the `LanguageModel` and `EmbeddingModel` layers in [TraceDemo.ts](../examples/trace-mining/TraceDemo.ts). Different answers can change both the ranking and the amount of downstream work.

## Price the next change

Suppose the team asks for a second dashboard and a fourth detector. The dashboard can reuse the same classifications. A new question about each eligible transcript adds 16 first attempts in this sample. At the same 80% eligibility rate and ten sessions per second, that's **691,200 additional inputs per day** before retries.

To turn that estimate into a budget, measure input and output tokens on representative transcripts and apply your provider's rates. Check [which prompt edits require new answers](reference/ai.md#choose-when-a-prompt-edit-needs-a-fresh-answer) before a backfill. For your own workers, measure throughput with [batches](reference/fn.md#batch-calls) and check [capacity limits](reference/engines.md#resources-and-scheduling-are-experimental). The [optimization notes](../OPTIMIZATION.md) separate possible savings from what `LocalPipelineEngine` does today.
