# Share work across documents and retry failed calls

Imagine you're extracting text from scanned documents. Halfway through a long document, your optical character recognition (OCR) service reports that it's busy. You'd like to retry the page it couldn't read without paying to read all the previous pages again.

If you can recognize each page independently, you can split the job into two functions. `ReadPage` asks the service to read one page. `Extract` assembles the answers in document order. Tractorbeam can then retry `ReadPage` on its own and [share its answer](concepts/functions-and-shared-work.md) wherever that page appears.

You'll send two documents. The first contains the same page twice, and the second contains it once. By inspecting the execution history, you'll see why both functions run more than once even though only the reader fails.

## Read a page

In the project you created in [Getting started](getting-started.md), put the following snippets in order in `Documents.ts`. The reader stands in for an OCR service: it reports a busy server on the first attempt and returns uppercase text on the second.

```ts
import { SqliteClient } from "@effect/sql-sqlite-node";
import {
  Execution,
  Fn,
  Inbox,
  LocalPipelineEngine,
  Pipeline,
  Query,
  View,
} from "@tractorbeam/pipelines";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const ReadPage = Fn.make("ReadPage", {
  input: Schema.Struct({ page: Schema.String, index: Schema.Int }),
  key: ["page"],
  output: Schema.String,
  error: Schema.String,
  retry: { maxAttempts: 2 },
  run: ({ page }) =>
    Effect.gen(function* () {
      const { members } = yield* Execution;
      if (members[0].attempt === 1) return yield* Effect.fail("busy");
      return page.toUpperCase();
    }),
});
```

## Choose what shares an answer

Notice that `ReadPage` receives both `page` and `index`, but `run` uses only `page`. Moving a page to the end of a document changes where its text belongs, but it doesn't change what the page says.

By default, Tractorbeam uses the entire input as the function's **memo key**. That would make the first and last positions different questions. With `key: ["page"]`, both positions refer to one **logical call**, identified within the pipeline by the function and its key. The engine can send either occurrence to the reader and share the result, even if the second request arrives while the first is running.

In a real reader, use immutable page content or a content ID. Include the model version or language if changing it should request a new answer. To sample again for every request, include a stable request ID. Sending more rows with the same key doesn't refresh the result.

## Call children from TypeScript

Sometimes you don't know which functions you'll need to call until your code starts running. You might need to inspect a document to decide which pages require OCR, or use the result of one model call to decide whether to make another.

Tractorbeam lets you express these decisions using ordinary TypeScript control flow.

When your function requests a result that isn't available yet, Tractorbeam records the dependency and suspends the function. This frees the worker to do other work while the dependency runs.

Once the result is available, Tractorbeam runs the function again from the beginning. This time, the call returns the recorded answer. This is called **replay**.

In our example, `Extract` is the parent function and `ReadPage` is its child. We already know which pages we need, so we can ask for all of them together:

```ts
const Extract = Fn.make("Extract", {
  input: Schema.Array(Schema.String),
  output: Schema.String,

  run: Effect.fn("Extract")(function* (pages: readonly string[]) {
    const lines = yield* Fn.all(
      pages.map((page, index) =>
        ReadPage({ page, index }).pipe(Effect.catch(() => Effect.succeed("[unreadable]"))),
      ),
    );
    return lines.join("\n");
  }),
});
```

`Fn.all` gives every page a chance to request its text before `Extract` suspends. A concurrent `Effect.all` can interrupt the remaining requests as soon as one suspends. Once the answers are ready, `Fn.all` returns them in page order, including duplicates. By catching a declared failure for each page separately, we can mark that page `[unreadable]` and still return the rest of the document.

If you need to read the first page to decide what to do next, use `yield* ReadPage({ page, index })` inside a single-input handler, then use an `if` statement to decide whether to request another page. Only calls through Tractorbeam create dependencies. Ordinary helpers like `lines.join` run locally and have no execution history.

## Keep the extracted text ready to read

Suppose you want the text ready when someone opens a document. Register a view that asks for the text as soon as a document arrives. Keep the document ID alongside the text so you can find the right result even when two documents have identical pages.

```ts
const Documents = Inbox.make("Documents", {
  schema: Schema.Struct({ id: Schema.String, pages: Schema.Array(Schema.String) }),
});

const Texts = View.make("Texts", {
  query: Query.from(Documents).select((d) => ({ id: d.id, text: Extract.call(d.pages) })),
});

const Library = Pipeline.make("Library", {
  inboxes: [Documents],
  functions: [ReadPage, Extract],
  views: [Texts],
});
```

Here `Extract.call(d.pages)` describes the answer the query needs. Register both functions because the worker also needs to run `ReadPage`, even though the query names only `Extract`. If you leave out `ReadPage`, your program won't type-check. Only successful `Extract` calls contribute rows to `Texts`.

If people open only a small fraction of the documents, you might prefer a one-off query that filters by document ID before calling `Extract`. That way you only pay to read the documents people ask for.

## Run it and inspect the work

Send document A first and wait for its text. Then send document B. This lets you check two kinds of sharing: two positions in A need the same page at once, and B needs a page the reader has already finished.

```ts
const program = Effect.gen(function* () {
  const library = yield* Library;
  yield* library.evaluate(Documents.insert([{ id: "A", pages: ["map", "map"] }]));
  yield* library.evaluate(Documents.insert([{ id: "B", pages: ["map"] }]));

  yield* Console.log(yield* library.snapshot(Texts));
  yield* Console.log(yield* library.evaluate(Query.from(Extract.dependencies).select((d) => d)));
  const parents = yield* library.evaluate(Query.from(Extract.physicalCalls).select((p) => p));
  const children = yield* library.evaluate(Query.from(ReadPage.physicalCalls).select((p) => p));
  yield* Console.dir({ parents, children }, { depth: 5 });
});

const live = LocalPipelineEngine.layerSql(Library).pipe(
  Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
);

await Effect.runPromise(program.pipe(Effect.provide(live)));
```

Run `node Documents.ts`. Document A contains `MAP\nMAP` and B contains `MAP`. The history queries don't ask for any more recognition. Match rows by ID, not by print order.

### Replay and retry

How many times did the reader actually try to recognize the page? Start with document A. Each **physical call** records one run of a worker handler. We've shortened the IDs so you can follow the two runs of the parent (`P`) and the two runs of its child (`C`).

| Physical call | Logical call | Attempt | What happens |
| --- | --- | --- | --- |
| P1 | `Extract(["map", "map"])` | 1 | Both positions need the same page. The parent waits for its text. |
| C1 | `ReadPage` for key `map` | 1 | The reader reports `busy`. Its retry budget allows another attempt. |
| C2 | Same reader | 2 | The reader succeeds with `MAP`. |
| P2 | Same parent | 1 | The worker starts `Extract` from the beginning. Both positions receive `MAP` and the parent returns `MAP\nMAP`. |

Start with `Extract.dependencies`. P1 requested the page at two different indexes. Both rows point to the same child logical ID because the page key is the same.

Now look inside each physical call's `members` array. Neither function batches inputs, so each array has one entry. Compare the `attempt` numbers for the same `logicalCallId`.

For `ReadPage`, you'll see **1** and **2** because the reader failed and tried again. For `Extract`, P1 and P2 both say **1**. P1 stopped without a result while it waited for the page. P2 finished that same attempt. That's why `Extract` can finish without a retry policy. See [Replay and retry](concepts/replay-and-retry.md) for how to tell the two apart in your own functions.

B has a different array of pages, so it needs a new logical call to `Extract`. It reuses the recorded page answer. `ReadPage.physicalCalls` still has just two rows.

## Handle failures and side effects

Why didn't `Effect.catch` substitute `[unreadable]` the first time the reader reported `busy`? The parent sees a typed failure only after the child's retries run out. If C2 also reported `busy`, both positions would show `[unreadable]`.

If a partial document would mislead your readers, declare an `error` schema on the parent and propagate the failure instead. A failed parent contributes no row. Inspect `Extract.logicalCalls` to distinguish failure from unfinished work. If the engine exhausts retries without a known result, the child and its waiting parent become `Indeterminate`; there's no typed error to catch.

Code before a child call can run again, even with retries disabled. Pass timestamps and random choices as inputs rather than generating them during replay. A fresh timestamp in a child key can cause the parent to request new work forever. Put model requests and other direct I/O in leaf functions. Even a leaf can repeat a write if the acknowledgment is lost. Use a stable idempotency key at the destination, or deliver query changes through an [outbox](reference/outbox.md) and deduplicate by delivery ID.

## Batch independent work

What if the service accepts several pages in one request? `Fn.all` tells Tractorbeam which pages you can read independently. **Batching** lets a worker serve several distinct logical calls in one physical call.

Two copies of `map` still need only one answer. But `map` and `legend` could travel together to a batch reader. Return one result per input in order. If only `legend` fails, the engine can retry it without `map`, so each answer must be independent of the other pages in the batch.

See [Fn](reference/fn.md) for a batch implementation and execution tables, [Ai](reference/ai.md) for model functions, and [Worker](reference/worker.md) to run handlers separately.
