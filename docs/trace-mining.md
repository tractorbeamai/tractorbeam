# Find recurring failures in agent traces

When you're deciding which agent mistake to fix first, it helps to know how many sessions it affects. An agent might repeat a failed command ten times in one session. Another mistake might happen just once in each of ten sessions. Counting mistakes alone would make those problems look equally widespread.

In this guide you'll build a ranking that counts [affected sessions separately from individual findings](concepts/queries-and-results.md). You'll also see what it costs to produce the ranking. At ten sessions per second, running three detectors on every transcript would send 2,592,000 inputs to a model each day, before you even ask what went wrong.

## Run the offline demo

Inside a copy of `examples/trace-mining` with Node.js 24 or later, run:

```sh
npm install
npm run dev
```

The [demo](../examples/trace-mining/src/TraceDemo.ts) sends 20 synthetic transcripts to the local engine with SQLite in memory, one every 100 milliseconds. It supplies fixed model responses, so you need no API key. The console stands in for a dashboard and a search index. Watch the changes as traces arrive, then look for `Top failures`:

| Model | Category             | Tool  | Findings | Traces |
| ----- | -------------------- | ----- | -------: | -----: |
| alpha | Ignored tool failure | shell |        8 |      4 |
| beta  | Ignored tool failure | shell |        6 |      3 |

The ranking accounts for seven of the twenty sessions. Did the other thirteen go well? Follow the queries in [TraceMining.ts](../examples/trace-mining/src/TraceMining.ts) to see which sessions we skipped, which ones the detectors cleared and which one we couldn't analyze.

## Skip short traces before inference

Suppose you're investigating long sessions where an agent seems to get stuck. You can narrow the search before sending any text to a model. Each `Traces` inbox row already includes the session ID, model, messages and token counts. The first query, `screened`, starts with a filter on the number of tokens the agent produced:

```ts
Query.from(Traces).where((t) => gt(t.outputTokens, 1_000));
```

Every fifth trace has only 500 output tokens. The other 16 have 1,500. Filtering here saves four inputs per detector, or twelve inputs in all. It also means the ranking can't tell you anything about mistakes in short sessions. If you're looking for agents that give up early, you might want to include those sessions too.

## Screen the remaining transcripts

Before asking for detailed evidence, we want to know which transcripts are worth a closer look. Did the agent repeat a failed action, abandon the task or contradict its tools? Each detector uses [Ai.generateObject](reference/ai.md) to return an object with a boolean `detected` field. `screened` adds the three answers to each long session, and `Candidates` keeps a session if any detector says yes:

```ts
const screened = Query.from(Traces)
  .where((t) => gt(t.outputTokens, 1_000))
  .select((t) => ({
    ...t,
    thrashing: Thrashing.call(t.messages),
    abandoned: Abandonment.call(t.messages),
    hallucination: Hallucination.call(t.messages),
  }));

Query.from(screened).where((t) =>
  or(t.thrashing.detected, t.abandoned.detected, t.hallucination.detected),
);
```

The demo sends 16 inputs to each detector. Eight transcripts contain `command not found`. Each triggers two detectors, but `or` makes a single decision about each row. We have eight transcripts to investigate, not sixteen.

## Extract evidence from each candidate

Knowing that an agent contradicted a tool tells you where to look. To understand what happened, you'll want the task it was attempting and quotes from the transcript. The `Suspicious` view asks for a task category and a list of findings with evidence. It keeps the trace ID and model alongside the answers so we can count sessions later.

```ts
Query.from(Candidates).select((t) => ({
  traceId: t.traceId,
  model: t.model,
  tokens: t.tokens,
  task: UnderstandTask.call(t.messages),
  findings: ExtractFailures.call(t.messages),
}));
```

You might expect eight rows in `Suspicious`, one for each candidate. There are seven. For `Fix test 18`, the offline model deliberately returns `{}` instead of an object with a `failures` array. The retry policy allows three attempts, including the first. All three fail.

An empty `failures` array would still produce a row: the model examined the transcript and reported no findings. A missing row means we don't have a usable answer. That difference matters when you report how many sessions you checked.

## Account for the missing trace

Counting rows in `Suspicious` can't tell you which session is missing. Start one step earlier, with `Candidates`. A left join keeps each candidate even if there's no matching call yet. Use the function's memo key to look up the call for its messages:

```ts
const extractions = Query.from(ExtractFailures.logicalCalls).select((c) => ({
  memoKey: c.memoKey,
  status: c.status._tag,
}));

export const ExtractionCoverage = Query.from(Candidates)
  .leftJoin(extractions, (t, c) => eq(ExtractFailures.memoKey(t.messages), c.memoKey))
  .groupBy(({ right }) => ({ status: right.status }))
  .aggregate(() => ({ traces: count() }));
```

Look for `Extraction coverage` in the output. Seven traces show `Succeeded` and one shows `Failed`. Grouping by the tag counts all successes together even when their findings differ. Because we started with transcripts, the totals count affected sessions even if several share one call. To see what failed, `FailedExtractions` reads the call's input and its status, here `Failed` with `InferenceFailed`, from the same history without asking the model to try again. It also lists `Indeterminate` calls, whose last attempt ended without a reply.

## Diagnose only serious findings

We have one row per successfully analyzed session, but each row contains several findings. To decide which ones merit a diagnosis, we need to look at their severities individually. `unnest` turns each finding into a row. That lets us filter out minor findings before asking a model to explain them. Labeling a finding needs its diagnosis, so each answer gets its own query:

```ts
const diagnosed = Query.from(Suspicious)
  .unnest((t) => ({ failure: t.findings.failures }))
  .where((t) => gt(t.failure.severity, 0.5))
  .select((t) => ({ ...t, diagnosis: Diagnose.call(t.failure) }));

const labeled = Query.from(diagnosed).select((t) => ({
  ...t,
  label: Canonicalize.call(t.diagnosis.rootCause),
}));
```

The `Failures` view picks its columns from `labeled`.

The seven transcripts yield three findings each. Of those 21 findings, seven describe verbose logging (severity 0.1). The other 14 describe the repeated command (0.8) or the false success claim (1).

Notice what we pass to `Diagnose`: the finding, including its evidence, but not the trace ID. In the demo, the same two findings recur exactly across all seven traces, so Tractorbeam needs just two diagnoses. If the quotes differed, those would be different inputs. `Canonicalize` gives both root causes the same category, `Ignored tool failure`, so we can count them together.

## Count affected sessions

Group by model, category and tool. Count every finding, but count each trace ID only once per group:

```ts
Query.from(Failures)
  .groupBy((f) => ({ model: f.model, category: f.category, tool: f.tool }))
  .aggregate((f) => ({ failures: count(), traces: count(distinct(f.traceId)) }));
```

Compare the two counts for `alpha` in the output. Each of four sessions has both a repeated command and a false success claim. `count()` gives you eight findings, while `count(distinct(f.traceId))` gives you four affected sessions. `TopFailures` sorts by affected sessions first, so `alpha` ranks ahead of `beta` with its three sessions. The `Dashboard` outbox delivers changes to the top 20 groups.

## Embed each label once

Suppose reviewers also want to search the findings by meaning. The dashboard can rank categories without a vector, so we can put the call to `Embed` in the `Search` outbox's query. We're embedding the category, not the individual quotes:

```ts
Query.from(Failures).select((f) => ({ ...f, embedding: Embed.call(f.category) }));
```

All 14 rows share one category, so they share one embedding across both models. The search index still gets a row for each finding, including its evidence and trace ID. If you want search to distinguish individual quotes, embed the evidence instead and budget for each distinct quote.

## Check the inference cost

How much work did those seven sessions take to find? Counting the rows in the ranking would miss the transcripts we screened and the extraction we retried. Counting every finding as a separate diagnosis would overestimate the work. Instead, compare the final `Provider inputs` counters with the rows at each stage:

| Function | Inputs | Why |
| --- | --: | --- |
| `Thrashing`, `Abandonment`, `Hallucination` | 48 | 16 transcripts each |
| `UnderstandTask` | 8 | One per candidate |
| `ExtractFailures` | 10 | Seven successes and three attempts for trace 18 |
| `Diagnose` | 2 | Two distinct serious findings |
| `Canonicalize` | 2 | Two distinct root causes |
| `Embed` | 1 | One shared label |

That's **70 language-model inputs and one embedding input**. These counters measure work, not dollars or billed tokens. The token counts on `Traces` describe the original agent sessions. To try real inference, replace the `LanguageModel` and `EmbeddingModel` layers in [TraceDemo.ts](../examples/trace-mining/src/TraceDemo.ts). Different answers can change both the ranking and the amount of downstream work.

## Price the next change

If you're replacing a detector, [check which answers it can reuse](models.md#decide-when-to-ask-again). A change to the model client can leave existing answers in place even when you want to recompute them.

Suppose the team asks for a second dashboard and a fourth detector. The dashboard can reuse the same classifications. A new question about each eligible transcript adds 16 first attempts in this sample. At the same 80% eligibility rate and ten sessions per second, that's **691,200 additional inputs per day** before retries.

To turn that estimate into a budget, measure input and output tokens on representative transcripts and apply your provider's rates. Check [which prompt edits require new answers](reference/ai.md#choose-when-a-prompt-edit-needs-a-fresh-answer) before a backfill.

Check throughput separately. If your embedding provider accepts four inputs in one [batch](reference/fn.md#batch-calls), you may be able to make fewer requests while paying for the same number of tokens. Measure how many transcripts your workers finish per second and compare that with your arrival rate. If you process ten per second and receive ten per second, you have no spare capacity to catch up after an outage.
