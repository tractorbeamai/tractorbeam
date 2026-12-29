# Fn

Use a **function** for work you want to share, retry or inspect independently. For example, if several documents contain the same scanned page, you can record the text once and reuse it at every position. Keep ordinary helpers like joining the pages into a string in TypeScript.

`Fn.make(name, options)` describes what one call accepts and what it can return: a successful output or a typed failure. You can ask for the [same answer](../concepts/functions-and-shared-work.md) in two places:

- In a query, use `F.call(expression)` to compute a value from a row.
- Inside a single-input handler, use `yield* F(value)` when your next decision depends on the answer.

Choose the input by asking **when would it be wrong to reuse this answer?** The same page in two documents can share text. The same page translated into two languages needs two answers. Include the target language in the [sharing key](#keys-decide-which-calls-are-shared).

## Declare and implement

Here `Classify` accepts the message alone. An empty message produces a typed failure so you can distinguish a missing message from a valid message classified as `"other"`.

```ts
import { Fn, Inbox, Query, eq } from "@tractorbeam/pipelines";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const Classify = Fn.make("Classify", {
  input: Schema.String,
  output: Schema.String,
  error: Schema.String,
  run: (message) =>
    message.length === 0
      ? Effect.fail("empty message")
      : Effect.succeed(message.includes("timed out") ? "timeout" : "other"),
});
```

Providing `run` here gives you `Classify.Live`, an Effect RPC handler layer. Supply any services `run` uses, such as the model in the [failure dashboard](../../examples/failures/src/Failures.ts). The worker supplies the execution context and scope.

If only the worker needs your model client, you can share the declaration with query authors without importing the client. Omit `run` and pass a handler or implementation options to `toLayer` where the worker runs:

```ts
const Embed = Fn.make("Embed", {
  input: Schema.String,
  output: Schema.Array(Schema.Finite),
});

export const EmbedLive = Embed.toLayer((text) => Effect.succeed([text.length]));
```

Register each function once in your [pipeline](pipeline.md), including functions that only another function calls. You can supply the implementations directly on the pipeline or run them on a separate [worker](worker.md).

## Declaration options

| Option | Default | Meaning |
| --- | --- | --- |
| `input` | required | Effect schema of the argument. |
| `output` | required | Schema of a successful result. |
| `error` | `Schema.Never` | Schema of declared failures. |
| `key` | implicit | `"input"` or a list of top-level field names for an object input. |
| `version` | none | String or number. Change it to [ask every question again](#ask-again-with-a-new-version). |
| `retry` | one attempt | `{ maxAttempts, initialDelay?, multiplier?, maxDelay? }`. |

These belong to the function itself, so set them on `Fn.make` even when you implement the function with `toLayer`.

The input, output and error can use any value [an inbox accepts](inbox.md#declare-an-inbox). Tagged errors work as failures, so you can filter on `status.error` and deliver it to an outbox.

**Retry budget.** To allow two retries, set `maxAttempts` to three. It must be a positive safe integer and includes the first attempt. Retry delays start at `initialDelay` (zero), scale by `multiplier` (positive and finite, default 2) and cap at `maxDelay` (uncapped by default). Durations accept Effect `Duration.Input` values.

The engine retries only declared failures and unknown results with budget left. An authorized attempt counts even if the worker disappears. A timeout doesn't guarantee the provider stopped. On the final attempt, a declared failure yields `Failed`; a missing reply yields `Indeterminate`.

## Keys decide which calls are shared

Suppose three traces contain the same message. You want to keep all three trace IDs, but you only need to classify the message once. Tractorbeam calls that one question a **logical call**. A single successful physical call can produce all three result rows.

Within a pipeline, the function ID and **memo key** identify that logical call across queries, views, outboxes and parent functions. Different functions never share results. Choose what goes into the key:

- Omit `key` or set `key: "input"` to include the full input.
- `key: ["model", "text"]` selects those fields and ignores others such as `requestId`.
- `key: []` selects no input fields. Use it only when every input is interchangeable.

For [structured generation](ai.md#choose-when-a-prompt-edit-needs-a-fresh-answer), the prompt template is always part of the memo key, regardless of which input fields you select.

The engine can run the handler with any input that has the key. If you leave out `requestId`, for example, the answer must be correct regardless of which request the engine picks.

Removing the last matching row removes its output from the query. If another row needs the same answer later, it can still share work in progress or reuse the recorded outcome, including a failure, as long as you keep [the pipeline's history](engines.md#storage-and-recovery).

### Ask again with a new version

Suppose you switch `Classify` to a better model. Editing `run` alone keeps every recorded answer. To classify the messages again, change `version`:

```ts
const ClassifyAgain = Fn.make("Classify", {
  input: Schema.String,
  output: Schema.String,
  error: Schema.String,
  version: "2026-12",
});
```

`version` is part of every memo key. The earlier answers stay in the function's history, and going back to the old version reuses them. Recorded failures get a new retry budget under the new version.

The new version applies to this function alone. A parent that already has an answer keeps it, so change the parent's `version` too if it should use the child's new answers.

## Call it from a query

```ts
const Failures = Inbox.make("Failures", {
  schema: Schema.Struct({ traceId: Schema.String, message: Schema.String }),
});

export const reasons = Query.from(Failures).select((f) => ({
  traceId: f.traceId,
  reason: Classify.call(f.message),
}));
```

`F.call(arg)` takes an input expression, which can be a whole row, and returns an output expression. The engine requests work only when evaluation reaches the call. Filters, untaken `caseWhen` branches and unused `coalesce` fallbacks can avoid it, but a call inside a [window](query.md#running-windows) always runs for every row the window reads. Here a trace appears in `reasons` only if `Classify` succeeds.

To find out how many traces a failure affects without running the classifier, use `F.memoKey(arg)`. It returns a branded string expression for the same key without requesting `F`. Join it to `F.logicalCalls.memoKey` as in [trace coverage](../../examples/trace-mining/src/TraceMining.ts).

## Call children and use `Fn.all`

When one answer determines what to ask next, use `yield* F(value)` inside a single-input handler. `F(value)` returns an Effect with the declared success and error types. The handler supplies its evaluation context.

Here the messages are independent. `Fn.all` lets each branch request the classification it needs before the parent stops to wait:

```ts
export const ClassifyMany = Fn.make("ClassifyMany", {
  input: Schema.Array(Schema.String),
  output: Schema.Array(Schema.String),
  error: Schema.String,

  run: (messages) => Fn.all(messages.map((message) => Classify(message))),
});
```

Register both functions in the pipeline. TypeScript tracks which functions `run` calls. If you leave out `Classify`, providing the engine leaves an unmet `"Fn/Classify"` requirement and your program won't type-check. A function that calls no others is a **leaf**: it never suspends.

If you build the [worker](worker.md) separately from the pipeline, TypeScript can't compare the two. A parent then becomes `Stopped` when it first asks for a function its pipeline doesn't include. Import one declaration of each function everywhere: a parent asks for its child by name, so another function with the same name and schemas would answer instead.

`Fn.all(jobs)` accepts a readonly array of Effects and returns an Effect of an array in input order. If any branch needs to wait, the parent suspends. Concurrent `Effect.all` can interrupt sibling branches at the first suspension. `Fn.all` lets them discover their own missing calls, but doesn't force a worker batch or guarantee simultaneous execution.

**If a child fails** after retries, its failure enters the Effect error channel. Catch it, map it or declare it on the parent. Retrying the parent doesn't refresh a failed child. Once all branches complete, the first unhandled typed failure in input order fails `Fn.all`. To keep partial results, handle failures inside each branch.

### Suspension and replay

If your function needs a child result that isn't ready, it can suspend. When it runs again, `run` starts from the beginning with recorded answers available. This can happen several times within a single attempt, even if you disable retries. See [Replay and retry](../concepts/replay-and-retry.md) for an example.

If the child exhausts its attempts without a known result, the parent becomes `Indeterminate` too. Creating a cycle of dependencies is an engine error.

Given the same input and recorded child outcomes, request the same work and return the same result. This rule applies even with `deterministic: false`. Avoid clocks, randomness, mutable state and direct I/O in replayable control flow. Keep external calls in leaves and make writes idempotent. Neither retries nor memoization guarantee exactly-once side effects.

## Implementation options

Pass these alongside `run` to `Fn.make` or as an object to `F.toLayer`.

| Option | Default  | Meaning                                                    |
| ------ | -------- | ---------------------------------------------------------- |
| `run`  | required | `(input) => Effect`, or `(inputs) => Effect` with `batch`. |

| `resources` | none | The [shared limits](engines.md#share-a-quota-across-functions) that each call uses. | | `deterministic` | `false` | Permit recomputation in place of retaining an outcome. | | `batch` | none | `{ maxSize, maxWait, key? }` for a leaf handler. | | `timeout` | none | Duration limit for a physical call, excluding retry backoff. |

A handler defect or protocol error records the physical call as `Rejected` and leaves the affected logical calls `Stopped` until you [reopen the pipeline with its history](engines.md#storage-and-recovery). Restarting doesn't reset the recorded attempt count.

An answer can also make a view or outbox query fail, for example when the query multiplies a score past the largest number it can represent. The engine reports an `EngineError` and stops the logical calls that returned the answer. Other logical calls and pipelines keep running. Handle the value in the query with [`caseWhen`](query.md#scalar-operators) or a filter before reopening the pipeline.

## When to declare a function deterministic

Set `deterministic: true` only if repeating the work is safe and every input sharing a key gives the same success or typed failure. Decoding immutable bytes qualifies. Sending email and always returning `true` does not. Leave it unset for model calls and observations of current data. The flag doesn't change sharing, retries or which logical calls the engine records.

## Batch calls

If your provider accepts several texts per request, you can send them together while keeping a separate result and retry budget for each input. Use `EmbedBatch` instead of `EmbedLive`:

```ts
export const EmbedBatch = Embed.toLayer({
  batch: { maxSize: 128, maxWait: "100 millis" },
  run: (texts) => Effect.succeed(texts.map((text) => Result.succeed([text.length]))),
});
```

A batch handler receives a nonempty readonly array and must return one `Result` per input in order.

- `maxSize` is an upper bound, not a target. Use a positive safe integer.
- `maxWait` is required, but the engine doesn't wait for a batch to fill. Your handler must be able to process a single input. Logical calls from different inserts can share a batch if they're ready at the same time.
- `batch.key` lists top-level input fields that must match for logical calls to travel together. For example, texts might need the same model but still need different vectors. This key doesn't affect memoization.

Batch handlers can serve as children but cannot request children. Each answer must depend only on its own input: retries can regroup failed items. A declared failure of the outer Effect fails every item. Invalid batches and wrong result counts reject the RPC rather than produce typed failures.

## Inspect missing results

An empty message won't appear in `reasons`. To see why, read the classifier's recorded failures:

```ts
export const failed = Query.from(Classify.logicalCalls)
  .where((c) => eq(c.status._tag, "Failed"))
  .select((c) => ({ message: c.input, error: c.status.error }));
```

You can query history without running the function again. Start with `logicalCalls` to check whether an answer exists. To see which logical calls ran together and what happened to each one, read `physicalCalls`.

| Relation | Columns and meaning |
| --- | --- |
| `F.logicalCalls` | `logicalCallId`, representative `input`, `memoKey` and `status`. One row per memo key. |
| `F.physicalCalls` | `physicalCallId`, `members`, `status` (`Running`, `Completed`, `Rejected` or `Indeterminate` in `status._tag`), `startedAt` and optional `completedAt` (UTC). A reported suspension completes the physical call. `Rejected` has a `reason`, such as a handler defect, and keeps it after you reopen the pipeline. |
| `F.dependencies` | `parentLogicalCallId`, parent `physicalCallId`, `childLogicalCallId` and child `functionId` for requests recorded on suspension. Different requested inputs can share a child ID. |

The type of a logical call's `status` is `Fn.Status<Output, Error>`. Filter on `status._tag` to narrow the type before reading a value or error:

- `Queued`, `Running`, `Suspended` and `Retrying` mean work is unfinished. A logical call can stay `Queued` because the rows that needed it are gone. It runs if a row needs it again.
- `Stopped` means the engine can't run the logical call and won't try again until you [reopen the pipeline](engines.md#storage-and-recovery). `status.reason` says why, for example because the handler threw.
- `Succeeded` carries the function's output in `status.value`, even when that value is `null`.
- `Failed` carries the declared failure in `status.error`. A failure that the engine will retry appears in `physicalCalls`, not as a final failure here.
- `Indeterminate` means the engine has no answer and won't try again. There's no typed error to inspect.

### Count attempts and retries

If three messages travel in one batch and one needs a retry, the worker receives two batches. The classifier has three logical calls and four attempts. To check those counts across the stored history, evaluate `Fn.profile(Classify)` or use it in a query:

```ts
const retried = Query.from(Fn.profile(Classify))
  .where((p) => Query.gt(p.retries, 0))
  .select((p) => ({ logicalCalls: p.logicalCalls, attempts: p.attempts, retries: p.retries }));
```

The profile returns one row, with zeros before the first logical call. `logicalCalls` includes work still waiting for a first attempt. `succeeded` and `failed` count final outcomes. `other` counts every remaining status, including `Indeterminate`. `physicalCalls` counts batches, including those still running. `attempts` counts distinct pairs of logical call ID and attempt number. `retries` counts the pairs with an attempt number above one.

To find the messages that needed another try, expand the batches and keep each retry once before looking up its input:

```ts
const retriedAttempts = Query.from(Classify.physicalCalls)
  .unnest((p) => ({ member: p.members }))
  .where((p) => Query.gt(p.member.attempt, 1))
  .select((p) => ({ logicalCallId: p.member.logicalCallId, attempt: p.member.attempt }))
  .distinct();

const retries = Query.from(retriedAttempts)
  .join(Classify.logicalCalls, (a, c) => eq(a.logicalCallId, c.logicalCallId))
  .select(({ left, right }) => ({ message: right.input, attempt: left.attempt }));
```

The `distinct()` matters when a parent resumes after a child answers. One attempt can span several physical calls, all with the same logical call ID and attempt number.

### See what happened to each input

Suppose the worker classifies three messages in a batch. Two succeed and one fails. You'll see one physical call with three entries in `members`. If the worker retries the failed message on its own, you'll see a second physical call with just that message's logical call ID.

Use `unnest` to get one row for each logical call in each physical call:

```ts
const history = Query.from(Classify.physicalCalls)
  .unnest((p) => ({ member: p.members }))
  .select((p) => ({
    physicalCallId: p.physicalCallId,
    logicalCallId: p.member.logicalCallId,
    attempt: p.member.attempt,
    result: p.member.result,
  }));
```

The `attempt` number starts at 1 for each logical call. A retry advances it. When a function waits for a child and [replays](../functions.md#replay-and-retry), the physical call ID changes but the attempt number stays the same. Count distinct `(logicalCallId, attempt)` pairs to see how many tries counted toward the retry budget.

Each `result` is an `Option<Result<Output, Error>>`. A reported success or failure gives you `Some`, even if the worker will retry the failure. A running, suspended or unanswered attempt has `None`. Use `logicalCallId` to look up the input and final outcome in `logicalCalls`.

Inside `run`, `yield* Execution` from `@tractorbeam/pipelines` provides the current `physicalCallId` and a nonempty `members` array of `{ logicalCallId, attempt }` in input order. A handler can call a provider several times or not at all, so check provider usage separately when estimating cost.
