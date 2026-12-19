# Getting started

By the end you will have a pipeline that classifies failure messages, counts them by reason, sends each change to an outbox and keeps its state in a SQLite file.

## Prerequisites

- Node.js 26 or later, which runs TypeScript files directly.
- pnpm 12.
- A clone of this repository. The SDK packages are not published yet, so the example lives in the workspace's `examples` package, which already depends on `@tractorbeam/sdk`, `@tractorbeam/engine` and `effect`.

```sh
git clone https://github.com/tractorbeamai/tractorbeam
cd tractorbeam
pnpm install
```

Add each snippet below to the end of `examples/Failures.ts`, in order. Together they make the whole file.

## Import the SDK

```ts title="examples/Failures.ts"
import { layerMemory } from "@tractorbeam/engine";
import { count, eq, Fn, Inbox, Outbox, Pipeline, Query } from "@tractorbeam/sdk";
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

## Declare a function

A `Fn` maps one value to another. This one asks a model service for a reason. `Model` is an ordinary Effect service, so you choose its implementation when you run the pipeline.

```ts
const Reason = Schema.Literals(["timeout", "other"]);

class Model extends Context.Service<
  Model,
  { classify: (message: string) => Effect.Effect<typeof Reason.Type> }
>()("examples/Failures/Model") {}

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

## Deliver the changes

An outbox sends a query's changes to a destination. `materialize()` also keeps the result readable with `snapshot`. This destination prints each delivery.

```ts
const Metrics = Outbox.make("Metrics", {
  query: totals.materialize(),
  to: ({ deliveryId, changes }) => Console.log("deliver", deliveryId, JSON.stringify(changes)),
});
```

## Name the pipeline

A pipeline lists every declaration. Its name identifies both the Effect service and its stored state.

```ts
const Analytics = Pipeline.make("Analytics", {
  inboxes: [Failures],
  functions: [Classify],
  outboxes: [Metrics],
});
```

## Append and read

`yield* Analytics` gives you the running pipeline. `append` takes a batch ID and its rows. The program appends `page-1` twice to show that a repeated batch ID adds nothing.

`snapshot` reads the materialized totals. `collect` answers a one-off question. It can call functions, and it reuses every outcome the pipeline already recorded.

```ts
const program = Effect.gen(function* () {
  const analytics = yield* Analytics;

  const page = [
    { traceId: "a", message: "Request timed out" },
    { traceId: "b", message: "Permission denied" },
  ];

  yield* analytics.append(Failures, "page-1", page);
  yield* analytics.append(Failures, "page-1", page);
  yield* analytics.append(Failures, "page-2", [{ traceId: "c", message: "Request timed out" }]);

  const { rows } = yield* analytics.snapshot(totals);
  yield* Console.log("totals", JSON.stringify(rows));

  const timeouts = yield* analytics.collect(
    Query.from(Failures)
      .where((f) => eq(Classify.call(f.message), "timeout"))
      .select((f) => ({ traceId: f.traceId })),
  );
  yield* Console.log("timeouts", JSON.stringify(timeouts));
});
```

## Run it in memory

Provide the model, then the engine. `layerMemory(Analytics)` runs the handlers in process. TypeScript rejects the program if you leave out `ModelLive`, because `Classify` needs `Model`.

```ts
const ModelLive = Layer.succeed(Model, {
  classify: (message) =>
    Console.log("classify", message).pipe(
      Effect.as(message.includes("timed out") ? ("timeout" as const) : ("other" as const)),
    ),
});

const Live = layerMemory(Analytics).pipe(Layer.provide(ModelLive));

await Effect.runPromise(program.pipe(Effect.provide(Live)));
```

```sh
node examples/Failures.ts
```

```text
classify Request timed out
classify Permission denied
deliver ["a",["f727e9e9-…","Metrics"]] [{"_tag":"Insert","row":{"reason":"timeout","failures":1}},{"_tag":"Insert","row":{"reason":"other","failures":1}}]
deliver ["a",["66a42cf6-…","Metrics"]] [{"_tag":"Remove","row":{"reason":"timeout","failures":1}},{"_tag":"Insert","row":{"reason":"timeout","failures":2}}]
totals [{"reason":"timeout","failures":2},{"reason":"other","failures":1}]
timeouts [{"traceId":"a"},{"traceId":"c"}]
```

The model runs twice for three traces. Trace `c` has the same message as `a`, so it reuses that outcome, but it still raises the timeout count. The second `page-1` produced no delivery. The update to the timeout count arrives as one removal and one insertion in the same delivery. The `collect` query called no model, because it found both outcomes recorded. Delivery IDs are opaque and differ on every run.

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

Run it twice from the `examples` directory:

```sh
cd examples
node Failures.ts
node Failures.ts
```

The first run prints the same lines as before. The second run reopens the `Analytics` pipeline from `analytics.db` and prints only the results:

```text
totals [{"reason":"timeout","failures":2},{"reason":"other","failures":1}]
timeouts [{"traceId":"a"},{"traceId":"c"}]
```

The file kept the batch receipts, so both pages are duplicates. It kept the classifications, so the model is not called, and it kept the delivered totals, so no delivery is sent.

Use one process per pipeline and file. Delete `analytics.db` when you change the pipeline's declarations, because the engine does not migrate stored state.

## Next steps

- [Query](reference/query.md) lists every operator and aggregate.
- [Fn](reference/fn.md) explains keys, memoization and batching.
- [Worker](reference/worker.md) moves the handlers into another process.
- [Engines](reference/engines.md) compares the engines and their limits.
