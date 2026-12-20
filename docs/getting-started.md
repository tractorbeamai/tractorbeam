# Getting started

Your team wants to know how many agent sessions failed because a request timed out. The traces contain free-form messages. You have a classifier that can read one message. How do you keep a dashboard current without paying to classify the same message over and over?

Build the counts behind that dashboard. You'll send three traces, retry a write and restart the application. Look for **three failures, two classifications and no new calls on restart**. A local stand-in for the model lets you run the whole example without an API key.

## Prerequisites

- Node.js 26.15.1, which runs TypeScript files directly.
- pnpm 12.28.0.
- A clone of this repository. The SDK packages are not published yet, so the example lives in the workspace's `examples` package, which already depends on `@tractorbeam/sdk`, `@tractorbeam/engine-local` and `effect`.

```sh
git clone https://github.com/tractorbeamai/tractorbeam
cd tractorbeam
pnpm install
mkdir -p examples/failures
```

Add each snippet below to the end of `examples/failures/Failures.ts`, in order. Together they make the whole file.

## Import the SDK

```ts title="examples/failures/Failures.ts"
import { LocalPipelineEngine } from "@tractorbeam/engine-local";
import { count, eq, Fn, Inbox, Outbox, Pipeline, Query, View } from "@tractorbeam/sdk";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
```

## Record one failure per trace

Keep the trace ID so you can open the original session from the dashboard. The **inbox** holds every failure you send. Its schema describes the fields on one row.

```ts
const Failures = Inbox.make("Failures", {
  schema: Schema.Struct({ traceId: Schema.String, message: Schema.String }),
});
```

## Describe the model

Your classifier takes a message and returns either `timeout` or `other`. Declare that contract as an [Effect](https://effect.website) service. `Effect.Effect<typeof Reason.Type>` describes work that produces one of those two values. You'll supply the code that does the work when you run the program.

```ts
const Reason = Schema.Literals(["timeout", "other"]);

class Model extends Context.Service<
  Model,
  { classify: (message: string) => Effect.Effect<typeof Reason.Type> }
>()("@tractorbeam/examples/failures/Failures/Model") {}
```

## Make the model callable from a query

Pass the message alone to `Classify`. By default Tractorbeam shares one answer for each distinct input. Including the trace ID would make every trace a different question.

```ts
const Classify = Fn.make("Classify", {
  input: Schema.String,
  output: Reason,
  run: (message) => Model.use((model) => model.classify(message)),
});
```

## Count failures by reason

Group traces by the classifier's answer. `count()` counts every trace in the group, even when several share an answer. Defining `totals` doesn't call the model.

```ts
const totals = Query.from(Failures)
  .groupBy((f) => ({ reason: Classify.call(f.message) }))
  .aggregate(() => ({ failures: count() }));
```

## Keep the totals readable

Register `totals` as a **view** to keep counting while the dashboard is closed. This can start paid work even when nobody is looking. For a report you only need occasionally, run a [one-off query](reference/pipeline.md#query) instead and leave out both the view and the outbox below.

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

An Effect **layer** supplies a service. Give `Model` a local implementation that logs each input so you can count calls. To use your own classifier, replace `classify` here and keep the rest of the pipeline unchanged.

```ts
const ModelLive = Layer.succeed(Model, {
  classify: (message) =>
    Console.log("classify", message).pipe(
      Effect.as(message.includes("timed out") ? ("timeout" as const) : ("other" as const)),
    ),
});
```

## Run it in memory

`LocalPipelineEngine.layerMemory(Analytics)` runs the handlers in process. TypeScript rejects the program if you leave out `ModelLive`, because `Classify` needs `Model`.

```ts
const Live = LocalPipelineEngine.layerMemory(Analytics).pipe(Layer.provide(ModelLive));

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

## Check the work behind the numbers

The repeated batch and the repeated message have different effects:

| Input | Traces counted so far | Model calls so far |
| --- | --: | --: |
| `page-1`: `a` times out, `b` gets permission denied | 2 | 2 |
| Retry `page-1` | 2 | 2 |
| `page-2`: `c` times out with the same message as `a` | 3 | 2 |

The retry produces no delivery. Trace `c` replaces the old timeout count of one with two, so the same delivery contains a removal and an insertion. Looking up the two trace IDs costs no extra inference.

If the counts look low, inspect the [classifier's recorded outcomes](reference/fn.md#inspect-missing-results). A failed classification contributes no group to the dashboard. Waiting on the receipt tells you processing finished, not that every classification succeeded.

## Keep state in SQLite

To keep classifications and receipts across restarts, give `LocalPipelineEngine` a SQLite file. Add the SQLite client import and change the `Live` layer:

```diff
+import { SqliteClient } from "@effect/sql-sqlite-node";
 import { LocalPipelineEngine } from "@tractorbeam/engine-local";
```

```diff
-const Live = LocalPipelineEngine.layerMemory(Analytics).pipe(Layer.provide(ModelLive));
+const Live = LocalPipelineEngine.layerSql(Analytics).pipe(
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
- [Engines](reference/engines.md) compares storage options and explains recovery limits.
