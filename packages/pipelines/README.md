# @tractorbeam/pipelines

Keep answers over documents, conversations and agent traces up to date without paying for the same model call twice.

You write the model call as a TypeScript function and the result you want as a query. Tractorbeam runs the function for inputs it hasn't answered, records each answer in SQLite and reuses it when you add data, ask a new question or restart the program.

## Give this to your coding agent

> Move the pipelines in this project to Tractorbeam using the guide in `@tractorbeam/pipelines` (`npx tractorbeam guide`).

## Install locally

```sh
npm install @tractorbeam/pipelines effect @effect/sql-sqlite-node
```

This is a beta: releases can change the API and the storage format. Tractorbeam doesn't migrate a database between versions, so start each version with a fresh file.

## Classify each message once

This program needs no API key. Save it as `failures.ts` in a project whose `package.json` has `"type": "module"`, then run `node failures.ts`.

```ts
import { SqliteClient } from "@effect/sql-sqlite-node";
import {
  count,
  Fn,
  Inbox,
  LocalPipelineEngine,
  Pipeline,
  Query,
  View,
} from "@tractorbeam/pipelines";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const Failures = Inbox.make("Failures", {
  schema: Schema.Struct({ session: Schema.String, message: Schema.String }),
  key: (row) => row.session,
});

// Your model call goes here.
const Classify = Fn.make("Classify", {
  input: Schema.String,
  output: Schema.String,
  run: (message) =>
    Effect.sync(() => {
      console.log("classify:", message);
      return message.includes("timed out") ? "timeout" : "other";
    }),
});

const Totals = View.make("Totals", {
  query: Query.from(Failures)
    .extend((f) => ({ reason: Classify.call(f.message) }))
    .groupBy((f) => ({ reason: f.reason }))
    .aggregate(() => ({ failures: count() })),
});

const Analytics = Pipeline.make("Analytics", {
  inboxes: [Failures],
  functions: [Classify],
  views: [Totals],
});

const program = Effect.gen(function* () {
  const analytics = yield* Analytics;

  const batch = Failures.insert([
    { session: "a", message: "Request timed out" },
    { session: "b", message: "Permission denied" },
    { session: "c", message: "Request timed out" },
  ]);

  yield* analytics.evaluate(batch);
  const { rows } = yield* analytics.snapshot(Totals);
  console.log(rows);
});

const live = LocalPipelineEngine.layerSql(Analytics).pipe(
  Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
);

await Effect.runPromise(program.pipe(Effect.provide(live)));
```

Three sessions failed, but `Classify` runs twice, because two of them have the same message. The totals still count all three.

To keep the answers between runs, move the program to `tractorbeam.run.ts`, export `LocalPipelineEngine.run(...)` with a SQLite file and start it with `npx tractorbeam run`. [Getting started](https://github.com/tractorbeamai/tractorbeam/blob/main/docs/getting-started.md#keep-state-in-sqlite) shows the change.

## Try it on real documents

Copy any directory from `node_modules/@tractorbeam/pipelines/examples/` into your project. Run `npm install` and `npm run dev` inside the copy. Try `trace-mining` without credentials, or use `predictions` to compare Caterpillar's forecasts with its next annual report. The [PDF examples](https://github.com/tractorbeamai/tractorbeam/tree/main/examples) use your Reducto and OpenAI keys. You pay to process new pages and can query stored answers without another model call.

Then read [what Tractorbeam is for](https://github.com/tractorbeamai/tractorbeam/blob/main/docs/README.md), or build a pipeline a step at a time in [Getting started](https://github.com/tractorbeamai/tractorbeam/blob/main/docs/getting-started.md).

## Supported environments

|            |                                                                                    |
| ---------- | ---------------------------------------------------------------------------------- |
| Node.js    | 24 and 26. Every change is tested against both.                                    |
| Effect     | 4.2.1 or later in version 4, as a peer dependency. Install it beside this package. |
| TypeScript | `strict`, with `nodenext` or `bundler` module resolution                           |
| Modules    | ESM only                                                                           |

The example runs in one Node.js process and stores its state in SQLite. On Cloudflare Workers, use a [Durable Object's SQLite storage](https://github.com/tractorbeamai/tractorbeam/tree/main/examples/cloudflare-do) instead of the Node client. Browsers aren't supported.

Import from the package root or from a named module such as `@tractorbeam/pipelines/Query`. The package includes files under `internal/` because the public modules need them, but you can't import them and they can change in any release.

## License

[Apache-2.0](https://github.com/tractorbeamai/tractorbeam/blob/main/LICENSE)
