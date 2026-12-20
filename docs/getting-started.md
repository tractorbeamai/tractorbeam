# Getting started

Classify three traces with two model calls. You'll run a local stand-in for the model, watch the counts change and reopen the same pipeline from SQLite. You don't need an API key.

## Prerequisites

- Node.js 26.15.1, which runs TypeScript files directly.
- pnpm 12.28.0.
- A clone of this repository. The SDK packages are not published yet, so the example lives in the workspace's `examples` package, which already depends on `@tractorbeam/sdk`, `@tractorbeam/engine` and `effect`.

```sh
git clone https://github.com/tractorbeamai/tractorbeam
cd tractorbeam
pnpm install
mkdir -p examples/failures
```

Add each snippet below to the end of `examples/failures/Failures.ts`, in order. Together they make the whole file.

## Import the SDK

```ts title="examples/failures/Failures.ts"
import { layerMemory } from "@tractorbeam/engine";
import { count, eq, Fn, Inbox, Outbox, Pipeline, Query, View } from "@tractorbeam/sdk";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
```

## Declare an inbox

An inbox holds immutable facts. Its Effect schema describes one row.

```ts
const Failures = Inbox.make("Failures", {
  schema: Schema.Struct({ traceId: Schema.String, message: Schema.String }),
});
```

## Describe the model

The model assigns one of two reasons to a message. `Model` is an Effect service, so you choose its implementation when you run the pipeline.

```ts
const Reason = Schema.Literals(["timeout", "other"]);

class Model extends Context.Service<
  Model,
  { classify: (message: string) => Effect.Effect<typeof Reason.Type> }
>()("@tractorbeam/examples/failures/Failures/Model") {}
```

## Make the model callable from a query

`Fn.make` tells the engine what goes into a call and what comes back. The worker runs `run` when the query needs an answer.

```ts
const Classify = Fn.make("Classify", {
  input: Schema.String,
  output: Reason,
  run: (message) => Model.use((model) => model.classify(message)),
});
```

## Count failures by reason

A query describes a relation. `Classify.call` uses the function inside it, and `count()` counts the rows in each group.

```ts
const totals = Query.from(Failures)
  .groupBy((f) => ({ reason: Classify.call(f.message) }))
  .aggregate(() => ({ failures: count() }));
```

## Keep the totals readable

A view keeps the counts up to date between reads.

```ts
const Totals = View.make("Totals", { query: totals });
```

## Deliver the changes

Use the same query for an outbox. Print each change so you can see what a destination would receive.

```ts
const Metrics = Outbox.make("Metrics", {
  query: totals,
  to: ({ deliveryId, changes }) => Console.log("deliver", deliveryId, JSON.stringify(changes)),
});
```

## Name the pipeline

A pipeline lists every declaration. Its name identifies both the Effect service and its stored state.

```ts
const Analytics = Pipeline.make("Analytics", {
  inboxes: [Failures],
  functions: [Classify],
  views: [Totals],
  outboxes: [Metrics],
});
```

## Append a batch

Start an Effect program. `yield* Analytics` gives you the running pipeline. `send` accepts a batch ID and its rows. Wait on the receipt for processing to finish. Keep this generator open for the next snippets.

```ts
const program = Effect.gen(function* () {
  const analytics = yield* Analytics;

  const page = [
    { traceId: "a", message: "Request timed out" },
    { traceId: "b", message: "Permission denied" },
  ];

  const first = yield* analytics.send(Failures, "page-1", page);
  yield* first.await;
```

## Retry the write

Send the same batch again. Reusing `page-1` keeps the inbox at two rows.

<!-- prettier-ignore -->
```ts
  yield* analytics.send(Failures, "page-1", page);
```

## Count a new occurrence

Trace `c` repeats a message from the first page. Give this batch its own ID so the new trace counts.

<!-- prettier-ignore -->
```ts
  const second = yield* analytics.send(Failures, "page-2", [
    { traceId: "c", message: "Request timed out" },
  ]);
  yield* second.await;
```

## Read the dashboard

`snapshot` reads the stored totals without starting any calls.

<!-- prettier-ignore -->
```ts
  const { rows } = yield* analytics.snapshot(Totals);
  yield* Console.log("totals", JSON.stringify(rows));
```

## Find the traces behind a count

Ask a one-off question with `query`. It can start new calls, but both answers are already available here. Close the generator after printing the result.

```ts
  const timeouts = yield* analytics.query(
    Query.from(Failures)
      .where((f) => eq(Classify.call(f.message), "timeout"))
      .select((f) => ({ traceId: f.traceId })),
  );
  yield* Console.log("timeouts", JSON.stringify(timeouts));
});
```

## Supply an offline classifier

Log each message the model actually sees.

```ts
const ModelLive = Layer.succeed(Model, {
  classify: (message) =>
    Console.log("classify", message).pipe(
      Effect.as(message.includes("timed out") ? ("timeout" as const) : ("other" as const)),
    ),
});
```

## Run it in memory

`layerMemory(Analytics)` runs the handlers in process. TypeScript rejects the program if you leave out `ModelLive`, because `Classify` needs `Model`.

```ts
const Live = layerMemory(Analytics).pipe(Layer.provide(ModelLive));

await Effect.runPromise(program.pipe(Effect.provide(Live)));
```

```sh
node examples/failures/Failures.ts
```

Here's one run with shortened delivery IDs. Row order and the grouping of changes into deliveries can vary.

```text
classify Request timed out
classify Permission denied
deliver ["a",["f727e9e9-…","Metrics"]] [{"_tag":"Insert","row":{"reason":"timeout","failures":1}}]
deliver ["a",["a7434245-…","Metrics"]] [{"_tag":"Insert","row":{"reason":"other","failures":1}}]
deliver ["a",["66a42cf6-…","Metrics"]] [{"_tag":"Remove","row":{"reason":"timeout","failures":1}},{"_tag":"Insert","row":{"reason":"timeout","failures":2}}]
totals [{"reason":"timeout","failures":2},{"reason":"other","failures":1}]
timeouts [{"traceId":"a"},{"traceId":"c"}]
```

The model runs twice for three traces. Trace `c` has the same message as `a`, so it reuses that outcome, but it still raises the timeout count. The second `page-1` produced no delivery. The update to the timeout count arrives as one removal and one insertion in the same delivery. The one-off query found both outcomes recorded and skipped inference. Delivery IDs are opaque and differ on every run.

## Keep state in SQLite

Swap the in-memory engine for `SqlPipelineEngine`, backed by an Effect SQL client. Change the engine import and the `Live` layer:

```diff
-import { layerMemory } from "@tractorbeam/engine";
+import { SqliteClient } from "@effect/sql-sqlite-node";
+import { SqlPipelineEngine } from "@tractorbeam/engine-sql";
```

```diff
-const Live = layerMemory(Analytics).pipe(Layer.provide(ModelLive));
+const Live = SqlPipelineEngine.layer(Analytics).pipe(
+  Layer.provide(SqliteClient.layer({ filename: "analytics.db" })),
+  Layer.provide(ModelLive),
+);
```

Run it twice from the `examples/failures` directory:

```sh
cd examples/failures
node Failures.ts
node Failures.ts
```

The first run produces the same counts as before. The second run reopens the `Analytics` pipeline from `analytics.db` and prints only the results:

```text
totals [{"reason":"timeout","failures":2},{"reason":"other","failures":1}]
timeouts [{"traceId":"a"},{"traceId":"c"}]
```

The file kept the batch receipts, so both pages are duplicates. It kept the classifications, so the model is not called, and it kept the delivered totals, so no delivery is sent.

Use one writer per pipeline and file. Choose a fresh filename when you change the declarations. The engine does not migrate stored state.

## Next steps

- [Query](reference/query.md) lists every operator and aggregate.
- [Test the pipeline](testing.md) to catch duplicate work even when the counts look right.
- [Run functions](functions.md) to share work between handlers and inspect retries.
- [Worker](reference/worker.md) moves the handlers into another process.
- [Engines](reference/engines.md) compares the engines and their limits.
