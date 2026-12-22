# Queries and results

A query describes how to compute a result from your data.

For example, you might write a query that classifies every failed agent session, another that counts failures by reason and a third that finds the sessions affected by a particular failure.

These queries have something in common: they all need to know why each session failed. You can define that computation once and use it to build the others.

In Tractorbeam, queries are ordinary TypeScript values. You can assign them to variables, return them from functions and compose them into larger queries. You don't need to create an intermediate table or run one query before defining the next.

## One definition, several questions

Start with `Failures` and `Classify` from [Getting started](../getting-started.md). Each row in `Failures` records the ID of an agent session and an error message. The dashboard needs a count for each reason. When you click the timeout count, you want to see which sessions to investigate.

```ts
const classified = Query.from(Failures).select((f) => ({
  traceId: f.traceId,
  reason: Classify.call(f.message),
}));

const totals = Query.from(classified)
  .groupBy((f) => ({ reason: f.reason }))
  .aggregate(() => ({ failures: count() }));

const timeouts = Query.from(classified)
  .where((f) => eq(f.reason, "timeout"))
  .select((f) => ({ traceId: f.traceId }));
```

Read `classified` as a description of a row: keep the session ID and ask the classifier for a reason. `totals` uses that description as its starting point. It groups the rows by reason and counts how many belong to each group.

The `timeouts` query starts from those same classified failures. It keeps just the ones whose reason is `timeout` and returns their session IDs. Both `eq` and `count` come from `@tractorbeam/pipelines`.

At this point you have three query definitions and no results yet. When you ask for `totals`, Tractorbeam works out which messages it needs to classify. If you later ask for `timeouts`, it can [reuse the answers](functions-and-shared-work.md) it already has.

## Count the right thing

If two sessions fail with the same message, the classifier can read that message once. The list still contains both sessions. Even if you select only `reason`, you get two copies of the same reason and `count()` counts both.

| Question                                 | What one row represents               |
| ---------------------------------------- | ------------------------------------- |
| How often did this happen?               | One occurrence                        |
| How many sessions did it affect?         | One distinct session                  |
| How many messages needed classification? | One distinct input to this classifier |

Now suppose one of those sessions times out a second time with the same message. You have **three failures, two affected sessions and one distinct message**. To measure how often users saw a failure, count all three rows. To measure how many sessions you need to review, count distinct session IDs instead.

If you're estimating cost, counting distinct messages tells you how many different questions you asked. It doesn't tell you how many attempts the engine authorized. For that, look at [execution history](../reference/fn.md#inspect-missing-results), where you can distinguish retries from repeated uses of the same answer.

## Choose when to run it

`analytics.evaluate(totals)` evaluates the query over the input present when you ask. Data arriving later belongs to a later evaluation. Register a [view](when-queries-run.md) if the result should keep changing after the call returns.

See [Query](../reference/query.md) for the operators or [mine agent traces](../trace-mining.md) to compare findings with affected sessions.
