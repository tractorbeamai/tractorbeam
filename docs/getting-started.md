# Getting started

Build a pipeline that counts failures by reason as agent sessions arrive. You'll see how Tractorbeam counts every failure while classifying each distinct message once.

You need Node.js 24 or later. Everything runs locally without an API key. Create a project and install Tractorbeam:

```sh
mkdir first-pipeline && cd first-pipeline
npm init --yes
npm pkg set type=module
npm install @tractorbeam/pipelines effect @effect/sql-sqlite-node
```

## Classify one message

There are two parts to a Tractorbeam program. First, you describe the data you expect to receive and the results you want to compute. Then you run the pipeline, send it data and read the results.

Save the following program as `first.ts`. Look for the two lines that print to the console. The first tells you when the classifier runs. The second shows you what the query returns. For now there's one of each, but that will change as you send more data.

```ts
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Fn, Inbox, LocalPipelineEngine, Pipeline, Query } from "@tractorbeam/pipelines";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const Failures = Inbox.make("Failures", {
  schema: Schema.Struct({ traceId: Schema.String, message: Schema.String }),
  key: (row) => row.traceId,
});

const Classify = Fn.make("Classify", {
  input: Schema.String,
  output: Schema.String,
  run: (message) =>
    Effect.gen(function* () {
      yield* Console.log("classify", message);
      return message.includes("timed out") ? "timeout" : "other";
    }),
});

const classified = Query.from(Failures).select((f) => ({
  traceId: f.traceId,
  reason: Classify.call(f.message),
}));

const Analytics = Pipeline.make("Analytics", {
  inboxes: [Failures],
  functions: [Classify],
});

const program = Effect.gen(function* () {
  const analytics = yield* Analytics;
  const first = Failures.insert([{ traceId: "a", message: "Request timed out" }]);
  yield* analytics.evaluate(first);
  const rows = yield* analytics.evaluate(classified);
  yield* Console.log(rows);
});

const live = LocalPipelineEngine.layerSql(Analytics).pipe(
  Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
);

await Effect.runPromise(program.pipe(Effect.provide(live)));
```

Run `node first.ts` after each step. Here's the first result:

```text
classify Request timed out
[ { traceId: 'a', reason: 'timeout' } ]
```

### How the program works

`Failures` is an **inbox**. It describes the shape of each failure your application sends to Tractorbeam.

`Classify` is a **function**. It takes an error message and returns a reason. We're using a simple string check here, but this is where you could call a language model or run your own classifier.

`classified` is a **query**. For every failure in the inbox, it keeps the trace ID and computes a reason using `Classify`.

Notice that defining the query doesn't run the classifier. Tractorbeam knows which inputs the classifier needs, but it doesn't need to compute anything until you ask for the result.

`Analytics` is the **pipeline** that brings the inbox and function together. We're going to read the results ourselves, so we leave out `outboxes`. You'd add an [outbox](reference/outbox.md) if you wanted to send changes to another system.

### When the classifier runs

Tractorbeam uses [Effect](https://effect.website/) to describe operations that can take time or fail. Inside `Effect.gen`, each `yield*` runs an operation and gives you its result. Here `yield* Analytics` gives you the running pipeline.

`Failures.insert(...)` describes the rows to add. The first `evaluate` appends the failure to the inbox. Each trace reports one failure here, so `key` uses the trace ID to recognize a retry. Nothing needs a classification yet. The second `evaluate` asks for the rows of `classified`. That's when you see the `classify` line.

The last line starts the local engine with an in-memory SQLite database and runs the program. For the next few steps, each run starts with an empty inbox and no saved classifications. Make each change to the same file, keeping the changes from the previous step.

## Send another failure

Add a different message to the first batch:

```diff
-  const first = Failures.insert([{ traceId: "a", message: "Request timed out" }]);
+  const first = Failures.insert([
+    { traceId: "a", message: "Request timed out" },
+    { traceId: "b", message: "Permission denied" },
+  ]);
```

You'll see two `classify` lines and two rows. The new message doesn't contain `timed out`, so its row has the reason `other`.

## Reuse a classification

Send a second batch before running the query. This time the session is new but the message is familiar.

```diff
+  const second = Failures.insert([{ traceId: "c", message: "Request timed out" }]);
+  yield* analytics.evaluate(second);
   const rows = yield* analytics.evaluate(classified);
```

You get **three rows and two classifications**. Tractorbeam makes two separate decisions here.

First, should it add the new session to the inbox? Yes. Trace `c` has a different key from trace `a`, even though the messages match. Sending trace `a` again would leave the original row in place.

Second, does the classifier need to run for both sessions that timed out? Look back at `Classify.call(f.message)`. The query passes only the message to the function. Sessions `a` and `c` have different IDs but the same message, so they can share an answer.

> **Sessions a and c** → **One classification** → **Two timeout rows**

Try changing the last message to `Gateway timed out`. You'll see a third call even though the reason is still `timeout`. Restore the original message before continuing.

## Keep the count current

So far, classification starts when you run the query. If you used that query to load a dashboard, the first person to open it after a busy weekend might have to wait for thousands of messages to be classified.

A **view** lets you do that work as the messages arrive. Let's keep a count for each failure reason so the dashboard can read the totals immediately.

```diff
-import { Fn, Inbox, LocalPipelineEngine, Pipeline, Query } from "@tractorbeam/pipelines";
+import { count, Fn, Inbox, LocalPipelineEngine, Pipeline, Query, View } from "@tractorbeam/pipelines";
```

```diff
+const totals = Query.from(classified)
+  .groupBy((f) => ({ reason: f.reason }))
+  .aggregate(() => ({ failures: count() }));
+const Totals = View.make("Totals", { query: totals });
+
 const Analytics = Pipeline.make("Analytics", {
+  views: [Totals],
```

`Query.from(classified)` uses the rows you just printed. `groupBy` puts rows with the same reason together, and `count()` counts the rows in each group. The two timeout rows still count separately even though they share a classification.

Registering `Totals` in the pipeline's `views` tells Tractorbeam to maintain those counts. Replace the one-off query with a read of the view:

```diff
-  const rows = yield* analytics.evaluate(classified);
+  const { rows } = yield* analytics.snapshot(Totals);
```

You should see the same two calls and these totals, in either order:

```text
[
  { reason: 'timeout', failures: 2 },
  { reason: 'other', failures: 1 }
]
```

A `snapshot` gives you the rows available at the moment you read it. Why are both counts ready? By default, `evaluate` waits for processing through the batch you insert. With `Totals` registered, that includes classification. If you want to keep accepting batches while the classifier runs, [pass `wait: false`](reference/pipeline.md#insert-a-batch).

## Keep state in SQLite

Each time you've run this program, you've watched it classify the same messages all over again. If the classifier were a paid model, each restart would cost you money.

To keep the inbox, classifications and counts between runs, use a SQLite file instead of `:memory:`. Choose a fresh filename and use one writer per file. Replace the last lines of `first.ts` so you can run the same program from the Tractorbeam command line:

```diff
-const live = LocalPipelineEngine.layerSql(Analytics).pipe(
-  Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
-);
-
-await Effect.runPromise(program.pipe(Effect.provide(live)));
+export default LocalPipelineEngine.run(
+  Analytics,
+  { storage: SqliteClient.layer({ filename: "analytics.db" }), providers: Layer.empty },
+  program,
+);
```

`LocalPipelineEngine.run` puts the pipeline, its storage and the program in one place. `providers` is where you'd supply a model client. This classifier doesn't call one, so pass `Layer.empty`.

The file now exports the program without running it. Rename it to `tractorbeam.run.ts`, the name that the `tractorbeam` command looks for:

```sh
mv first.ts tractorbeam.run.ts
npx tractorbeam run
```

Run `npx tractorbeam run` a second time. The second run prints the same totals **without a single `classify` line**. SQLite kept the trace keys and the answers. Sending the same traces again doesn't add more failures.

## Next steps

Learn how [continuous computation](concepts/continuous-computation.md) works, or [connect your own classifier](models.md). The [full dashboard example](../examples/failures/src/Failures.ts) also delivers changes to an outbox. To run it, clone the repository, then run `pnpm install` and `pnpm --filter @tractorbeam/example-failures dev`. To index real PDFs, copy the [context library starter](../starters/context/README.md).
