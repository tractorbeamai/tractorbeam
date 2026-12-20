# Share work across documents and retry failed calls

Two documents contain the same scanned page. One includes it twice. You want the text in all three places, but you only need to recognize the page once. What happens if the recognition service is busy on the first try?

Separate the expensive question, “What does this page say?”, from the assembly step, “Which pages belong in this document, and in what order?” You can retry the reader without losing the order or charging each document for its own copy.

After [Getting started](getting-started.md), put the following snippets in order in `examples/Documents.ts`. The reader stands in for an OCR service: it reports a busy server on the first attempt and returns uppercase text on the second.

```ts
import { LocalPipelineEngine } from "@tractorbeam/engine-local";
import { Execution, Fn, Inbox, Pipeline, Query, View } from "@tractorbeam/sdk";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const ReadPage = Fn.make("ReadPage", {
  input: Schema.Struct({ page: Schema.String, index: Schema.Int }),
  key: ["page"],
  output: Schema.String,
  error: Schema.String,
  retry: { maxAttempts: 2 },
  run: ({ page }) =>
    Effect.gen(function* () {
      const { attempts } = yield* Execution;
      if (attempts[0].attempt === 1) return yield* Effect.fail("busy");
      return page.toUpperCase();
    }),
});
```

## Choose what shares an answer

A **logical call** is one question, identified within the pipeline by the function and its memo key. The default key includes the entire input. Here `key: ["page"]` says the text is independent of position. The engine can send either occurrence to the reader and share the result, even while work is in flight.

In a real reader, use immutable page content or a content ID. Include the model version or language if changing it should request a new answer. To sample again for every request, include a stable request ID. Sending more rows with the same key doesn't refresh the result.

## Call children from TypeScript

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

Inside a single-input handler, `yield* ReadPage({ page, index })` asks the engine for a child result. Use successive `yield*` calls when the next input depends on the last answer. Ordinary `if` statements can skip work entirely. An ordinary helper like `lines.join` runs locally and has no execution history.

The pages are independent, so `Fn.all` lets every branch request its missing children before the parent stops. A concurrent `Effect.all` can interrupt siblings at the first suspension. `Fn.all` returns answers in input order, including duplicates. Catching a declared failure inside each branch keeps the other pages intact.

## Keep the extracted text ready to read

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
  outboxes: [],
});
```

`Extract.call(d.pages)` describes a query expression. Register both functions once, even though the query names only `Extract`. The view needs an answer when a document arrives. A one-off query can also create demand. A filter before the call can save work by excluding rows. Only successful calls contribute rows to `Texts`.

## Run it and inspect the work

```ts
const program = Effect.gen(function* () {
  const library = yield* Library;
  const first = yield* library.send(Documents, "first", [{ id: "A", pages: ["map", "map"] }]);
  yield* first.await;
  const second = yield* library.send(Documents, "second", [{ id: "B", pages: ["map"] }]);
  yield* second.await;

  yield* Console.log((yield* library.snapshot(Texts)).rows);
  yield* Console.log(yield* library.query(Query.from(Extract.dependencies).select((d) => d)));
  yield* Console.log(yield* library.query(Query.from(Extract.attempts).select((a) => a)));
  yield* Console.log(yield* library.query(Query.from(ReadPage.attempts).select((a) => a)));
});

await Effect.runPromise(program.pipe(Effect.provide(LocalPipelineEngine.layerMemory(Library))));
```

Run `node examples/Documents.ts`. Document A contains `MAP\nMAP` and B contains `MAP`. The history queries don't ask for any more recognition. Match rows by ID, not by print order.

### One document, four invocations

Here is A's history before B arrives. Each **physical call** is one authorized worker invocation. The letters below stand for physical UUIDs.

| Physical call | Logical call | Attempt | What happens |
| --- | --- | --- | --- |
| P1 | `Extract(["map", "map"])` | 1 | Both positions request text. The parent suspends and releases its worker slot. |
| C1 | `ReadPage` for key `map` | 1 | The reader reports `busy`. Its retry budget allows another attempt. |
| C2 | Same reader | 2 | The reader succeeds with `MAP`. |
| P2 | Same parent | 1 | The worker starts `Extract` from the beginning. Both positions receive `MAP` and the parent returns `MAP\nMAP`. |

`Extract.dependencies` links P1 to the same child logical ID twice: the inputs have different indexes but the same key. P1 and P2 each have a row in `Extract.attempts`, both numbered **1**. P1 has no result; P2 has the success. **Replay continues an attempt. Retry spends another one.** The parent needs no retry policy to finish.

B has a different array, so it needs a new `Extract` call. It reuses the recorded page answer. `ReadPage.attempts` still has just two rows.

## Handle failures and side effects

The parent sees a typed failure only after the child's retries run out. If C2 also reported `busy`, both positions would show `[unreadable]`. You can instead declare an `error` schema on the parent and propagate the failure. A failed parent contributes no row. Inspect `Extract.logicalCalls` to distinguish failure from unfinished work. If the engine exhausts retries without a known result, the child and its waiting parent become `indeterminate`; there's no typed error to catch.

Code before a child call can run again, even with retries disabled. Pass timestamps and random choices as inputs rather than generating them during replay. A fresh timestamp in a child key can cause the parent to request new work forever. Put model requests and other direct I/O in leaf functions. Even a leaf can repeat a write if the acknowledgment is lost. Use a stable idempotency key at the destination, or deliver query changes through an [outbox](reference/outbox.md) and deduplicate by delivery ID.

## Batch independent work

`Fn.all` exposes independent requests. **Batching** lets a worker serve several distinct logical calls in one physical invocation. Two copies of `map` need only one answer; `map` and `legend` could travel together to a batch reader. Return one result per input in order. The engine can retry just the failures, so an answer must not depend on its neighbors.

See [Fn](reference/fn.md) for a batch implementation and execution tables, [Ai](reference/ai.md) for model functions, and [Worker](reference/worker.md) to run handlers separately.
