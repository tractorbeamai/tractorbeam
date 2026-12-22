# Test the result and the cost of a pipeline

Two sessions end with the same error message. Your dashboard should count two failures, but if the classifier only needs the message, you should pay to classify it once. How would you know if a change to the [function's key](concepts/functions-and-shared-work.md) doubled the work without changing the count?

You can test both expectations in the same program. Read the rows the dashboard would display, then query the classifier's execution history to see how many attempts it took to produce them. We'll use SQLite in memory and [Effect Vitest](https://github.com/Effect-TS/effect-smol/tree/main/packages/vitest) so you can run the test without setting up a database or a model account.

## Give each test a fresh pipeline

After `pnpm install`, put the following snippets in `packages/sdk/test/Failures.test.ts`, in order. The SDK package already has the test dependencies.

Start with the data that lets you tell the sessions apart. Even when two messages match, each session has its own `traceId`.

```ts title="packages/sdk/test/Failures.test.ts"
import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect, it } from "@effect/vitest";
import { Fn, Inbox, LocalPipelineEngine, Pipeline, Query, View, count } from "@tractorbeam/sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const Failures = Inbox.make("Failures", {
  schema: Schema.Struct({ traceId: Schema.String, message: Schema.String }),
});
```

## Stand in for the model

We're testing when Tractorbeam asks for a classification, so we don't need a model to decide what the message means. Keep `Fn.make` and give `run` a fixed answer. That way the engine still decides which calls can share an answer, and the test doesn't depend on what a model happens to return.

```ts
const Classify = Fn.make("Classify", {
  input: Schema.String,
  output: Schema.String,
  run: () => Effect.succeed("timeout"),
});
```

## Keep the count up to date

Group the failures by the reason `Classify` returns. Notice which value crosses the function boundary: `Classify.call(f.message)` asks about the message alone. `count()` still sees every failure in the group, including failures that share a classification.

```ts
const Totals = View.make("Totals", {
  query: Query.from(Failures)
    .groupBy((f) => ({ reason: Classify.call(f.message) }))
    .aggregate(() => ({ failures: count() })),
});

const Analytics = Pipeline.make("Analytics", {
  inboxes: [Failures],
  functions: [Classify],
  views: [Totals],
  outboxes: [],
});
```

## Retry one write and send one new fact

We'll insert the same page twice, as if the sender lost the reply and tried again. Use `wait: false` to compare the IDs of the two evaluations. Then insert a different session with a new batch ID and trace ID but the same message.

`it.effect` lets the test return an Effect directly. Build the SQLite client inside the test so each run starts without data or answers from another test. The last insert waits for processing through both pages by default, so the snapshot shows the final count.

```ts
const Live = LocalPipelineEngine.layerSql(Analytics).pipe(
  Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
);

it.effect("two traces share one classification even after a duplicate insert", () =>
  Effect.gen(function* () {
    const analytics = yield* Analytics;
    const page = Failures.insert([{ traceId: "a", message: "Request timed out" }]);
    const first = yield* analytics.evaluate(page, { id: "page-1", wait: false });
    yield* first;
    const replay = yield* analytics.evaluate(page, { id: "page-1", wait: false });
    expect(replay.id).toBe(first.id);

    const next = Failures.insert([{ traceId: "b", message: "Request timed out" }]);
    yield* analytics.evaluate(next, { id: "page-2" });

    const { rows } = yield* analytics.snapshot(Totals);
    expect(rows).toEqual([{ reason: "timeout", failures: 2 }]);

    const attempts = yield* analytics.evaluate(
      Query.from(Classify.physicalCalls)
        .unnest((p) => ({ call: p.calls }))
        .select((p) => ({ attempt: p.call.attempt })),
    );
    expect(attempts).toEqual([{ attempt: 1 }]);
  }).pipe(Effect.provide(Live)),
);
```

Run the file from the repository root:

```sh
pnpm --filter @tractorbeam/sdk exec vitest run test/Failures.test.ts
```

The test should pass. The total of two rules out two mistakes: counting the retried page would give you three failures, and dropping the new trace because its message looked familiar would give you one.

If the classifier processed the same message twice, the count would still be right. That's why the test also reads `Classify.physicalCalls`. Each physical call lists the logical calls it handled. `unnest` gives us one row per input in each batch, so the test would catch the extra work even if both inputs went to the worker together.

## Check that different inputs stay separate

Could the test also pass if the engine reused the first answer for _every_ message? To check, change only `b`'s message to `Gateway timed out` and run the test again. The stand-in still returns `timeout`, so the total stays at two. This time the last assertion should fail.

For this version of the test, change the expected attempts to `[{ attempt: 1 }, { attempt: 1 }]`. Each distinct message starts its own first attempt. An attempt numbered `2` would mean the engine retried the same call, which isn't what happened here.

This test uses one model input per physical call and no retries. If you add batching or child calls, [distinguish physical calls from attempts](reference/fn.md#inspect-missing-results). To check actual provider usage, count inputs at the provider as in [trace mining](trace-mining.md#check-the-inference-cost).

## Choose what to run for real

The in-memory test tells you what happens when the same pipeline receives a page twice. To check that the engine recognizes the batch ID after a restart, run the test with a [SQLite file](getting-started.md#keep-state-in-sqlite) and reopen the same file between inserts.

If you deploy workers over HTTP, run the same inputs through a real worker before you ship. Check that the worker can reach its dependencies and that the destination ends up with the same rows as in your local test. Compare the changes across deliveries rather than expecting them to arrive in the same groups. Two calls that finish together on your machine may finish seconds apart over the network.
