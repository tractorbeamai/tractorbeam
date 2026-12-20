# Test the result and the cost of a pipeline

Adding a trace ID to a classifier's input could double the number of calls in this example without changing a single number on the dashboard. Test both the **answer** and the **work** with `LocalPipelineEngine.layerMemory` and [Effect Vitest](https://github.com/Effect-TS/effect-smol/tree/main/packages/vitest).

## Give each test a fresh pipeline

After `pnpm install`, put the following snippets in `packages/e2e/test/Failures.test.ts`, in order. The workspace's E2E package already has the test dependencies.

```ts title="packages/e2e/test/Failures.test.ts"
import { expect, it } from "@effect/vitest";
import { LocalPipelineEngine } from "@tractorbeam/engine-local";
import { Fn, Inbox, Pipeline, Query, View, count } from "@tractorbeam/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Failures = Inbox.make("Failures", {
  schema: Schema.Struct({ traceId: Schema.String, message: Schema.String }),
});
```

## Stand in for the model

Return a fixed answer. Keep the real function declaration so you exercise the engine's rules for sharing calls.

```ts
const Classify = Fn.make("Classify", {
  input: Schema.String,
  output: Schema.String,
  run: () => Effect.succeed("timeout"),
});
```

## Keep the count up to date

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

Use `it.effect` to return an Effect directly. Provide `LocalPipelineEngine.layerMemory(Analytics)` inside the test so the next test starts without its receipts or results.

```ts
it.effect("two traces share one classification even after a duplicate send", () =>
  Effect.gen(function* () {
    const analytics = yield* Analytics;
    const first = [{ traceId: "a", message: "Request timed out" }];
    const receipt = yield* analytics.send(Failures, "page-1", first);
    yield* receipt.await;

    const replay = yield* analytics.send(Failures, "page-1", first);
    expect(replay.id).toBe(receipt.id);

    const next = yield* analytics.send(Failures, "page-2", [
      { traceId: "b", message: "Request timed out" },
    ]);
    yield* next.await;

    const { rows } = yield* analytics.snapshot(Totals);
    expect(rows).toEqual([{ reason: "timeout", failures: 2 }]);

    const attempts = yield* analytics.query(
      Query.from(Classify.attempts).select((a) => ({ attempt: a.attempt })),
    );
    expect(attempts).toEqual([{ attempt: 1 }]);
  }).pipe(Effect.provide(LocalPipelineEngine.layerMemory(Analytics))),
);
```

Run the file from the repository root:

```sh
pnpm --filter @tractorbeam/e2e exec vitest run test/Failures.test.ts
```

If the engine counted a retried page, you'd see three failures. If it dropped a new trace because its message looked familiar, you'd see one. If it ran the classifier twice, the count would still be right, but the last assertion would fail.

## Check that different inputs stay separate

Change only `b`'s message to `Gateway timed out`. The stand-in still returns `timeout`, so the total stays at two. The last assertion should fail until you expect `[{ attempt: 1 }, { attempt: 1 }]`. Each distinct message starts its own first attempt.

This test uses one model input per invocation and no retries. If you add batching or child calls, [distinguish invocations from attempts](reference/fn.md#inspect-missing-results). To check actual provider usage, count inputs at the provider as in [trace mining](trace-mining.md#check-the-inference-cost).

## Choose what to run for real

Use [SQLite](getting-started.md#keep-state-in-sqlite) and reopen the same file to test recovery. An in-memory test can't show what survives a restart.

For HTTP workers, run `pnpm --filter @tractorbeam/e2e test`. The [analytics tests](../packages/e2e/test/Analytics.test.ts) use `it.live` and real Node.js processes. They check the same results in three deployments and compare the delivered changes without assuming how many arrived together.
