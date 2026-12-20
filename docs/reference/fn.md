# Fn

Use a **function** for work you want to share, retry or inspect independently. For example, if several documents contain the same scanned page, you can record the text once and reuse it at every position. Keep ordinary helpers like joining the pages into a string in TypeScript.

`Fn.make(name, options)` declares one input and one output or typed failure. A query uses `F.call(expression)`. A single-input handler uses `yield* F(value)`. Both can share the same answer. [Run the document example](../functions.md) or [trace a retry](../functions.md#one-document-four-invocations).

## Declare and implement

```ts
import { Fn, Inbox, Query, isFailure, isSome } from "@tractorbeam/sdk";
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

Inline `run` adds `Classify.Live`, an Effect RPC handler layer. Its requirements include services used by `run`, such as the model in [Getting started](../getting-started.md). The worker supplies the execution context and scope. To separate the contract from the implementation, omit `run` and pass a handler or implementation options to `toLayer`:

```ts
const Embed = Fn.make("Embed", {
  input: Schema.String,
  output: Schema.Array(Schema.Finite),
});

export const EmbedLive = Embed.toLayer((text) => Effect.succeed([text.length]));
```

Register each function once in [Pipeline](pipeline.md), including children. An engine given the pipeline directly needs implementations. A separate [Worker](worker.md) can host implementations for a pipeline of declarations. `F.id` is the name, `F.rpc` the procedure, and `F.input`, `F.output` and `F.error` the schemas.

## Declaration options

| Option   | Default        | Meaning                                                              |
| -------- | -------------- | -------------------------------------------------------------------- |
| `input`  | required       | Effect schema of the argument.                                       |
| `output` | required       | Schema of a successful result.                                       |
| `error`  | `Schema.Never` | Schema of declared failures.                                         |
| `key`    | implicit       | `"input"` or a list of top-level field names for an object input.    |
| `_tag`   | `"Fn"`         | Function kind, used by specialized declarations such as [Ai](ai.md). |
| `config` | none           | Static JSON object describing the declaration.                       |

## Keys decide which calls are shared

Within the pipeline, the function ID and memo key identify one logical call across queries, views, outboxes and parents. Different functions never share results. Three matching rows can share one invocation and still produce three rows.

- Omit `key` to include the full input and any specialized kind and configuration.
- `key: "input"` uses the full input without static configuration.
- `key: ["model", "text"]` uses just those fields, excluding static configuration and other fields such as `requestId`. `key: []` gives every input the same key.

The engine can pick any representative input for a key. Include every distinction that matters to the answer. Removing the last matching row removes its output, not its recorded answer. Returning demand can share in-flight work or reuse a terminal outcome, including a failure. [LocalPipelineEngine](engines.md#storage-and-recovery) retains history for the layer's lifetime in memory or across restarts with a SQLite file.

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

`F.call(arg)` maps an input expression (including a whole row) to an output expression. Evaluation creates demand when it reaches the call. Filters and untaken branches can avoid it. Rows requiring an answer appear only on success. `F.memoKey(arg)` returns a branded string expression for the same key without demanding `F`. Join it to `F.logicalCalls.memoKey` to count affected rows, as in [trace coverage](../../examples/trace-mining/TraceMining.ts).

## Call children and use `Fn.all`

```ts
export const ClassifyMany = Fn.make("ClassifyMany", {
  input: Schema.Array(Schema.String),
  output: Schema.Array(Schema.String),
  error: Schema.String,
  run: (messages) => Fn.all(messages.map((message) => Classify(message))),
});
```

`F(value)` returns an Effect with the declared success and error types. The single-input handler supplies its evaluation context. Use `yield* F(value)` for sequential dependencies. A child failure after retries enters the Effect error channel; catch it, map it or declare it on the parent. Retrying the parent doesn't refresh a failed child.

`Fn.all(jobs)` accepts a readonly array of Effects and returns an Effect of an array in input order. Each branch can discover missing calls independently, unlike concurrent `Effect.all`, where suspension can interrupt siblings. If any branch suspends, the parent suspends. Once all complete, the first unhandled typed failure in input order fails the combined Effect. Handle failures inside each branch for partial results. `Fn.all` neither forces a worker batch nor guarantees simultaneous execution.

### Suspension and replay

1. If the worker lacks a requested child result, it reports the missing requests and releases the slot. The engine links them to logical calls, reusing matching keys. Unknown children and cyclic dependencies are engine errors.
2. A result from the latest suspension makes the parent runnable. The worker restarts `run` from the beginning with recorded answers paired to the requested inputs. It can suspend again. An indeterminate child leaves the waiting parent indeterminate.
3. Each replay gets a new physical ID but keeps the same logical ID and attempt number. Replay incurs no retry delay. A retry advances the attempt number and applies backoff.

Given the same input and recorded child outcomes, request the same work and return the same result. This rule applies even with `deterministic: false`. Avoid clocks, randomness, mutable state and direct I/O in replayable control flow. Keep external calls in leaves and make writes idempotent. Neither retries nor memoization guarantee exactly-once side effects.

## Implementation options

Pass these alongside `run` to `Fn.make` or as an object to `F.toLayer`.

| Option | Default | Meaning |
| --- | --- | --- |
| `run` | required | `(input) => Effect`, or `(inputs) => Effect` with `batch`. |
| `deterministic` | `false` | Permit recomputation in place of retaining an outcome. |
| `batch` | none | `{ maxSize, maxWait, key? }` for a leaf handler. |
| `resources` | none | [Resource requirements](engines.md#resources-and-scheduling-are-experimental) for admission. |
| `timeout` | none | Duration limit for an invocation, excluding retry backoff. |
| `retry` | one attempt | `{ maxAttempts, initialDelay?, multiplier?, maxDelay? }`. |

`maxAttempts` is a positive safe integer including the first attempt. Retry delays start at `initialDelay` (zero), scale by `multiplier` (positive and finite, default 2) and cap at `maxDelay` (uncapped by default). Durations accept Effect `Duration.Input` values.

The engine retries only declared failures and unknown results with budget left. An authorized attempt counts even if the worker disappears. A timeout doesn't guarantee the provider stopped. An exhausted typed failure yields `failed`; an exhausted unknown result yields `indeterminate`. Handler defects and protocol errors bypass the function retry policy.

## When to declare a function deterministic

Set `deterministic: true` only if repeating the work is safe and every input sharing a key gives the same success or typed failure. Decoding immutable bytes qualifies. Sending email and always returning `true` does not. Leave it unset for model calls and observations of current data. The flag doesn't change sharing or retries. `LocalPipelineEngine` retains both kinds of calls.

## Batch calls

```ts
export const EmbedBatch = Embed.toLayer({
  batch: { maxSize: 128, maxWait: "100 millis" },
  run: (texts) => Effect.succeed(texts.map((text) => Result.succeed([text.length]))),
});
```

`EmbedBatch` is an alternative to `EmbedLive`. A batch handler receives a nonempty readonly array of at most `maxSize` inputs and must return one `Result` per input in order. Use a positive safe integer for `maxSize`. `maxWait` is required, but `LocalPipelineEngine` dispatches available work without waiting for the batch to fill. `batch.key` lists top-level input fields that must match for calls to travel together. It doesn't affect memoization.

Batch handlers can serve as children but cannot request children. Each answer must depend only on its own input: retries can regroup failed items. A declared failure of the outer Effect fails every item. Invalid batches and wrong result counts reject the RPC rather than produce typed failures.

## Inspect missing results

```ts
export const failed = Query.from(Classify.logicalCalls)
  .where((c) => isSome(c.outcome))
  .where((c) => isFailure(c.outcome.value))
  .select((c) => ({ message: c.input, error: c.outcome.value.failure }));
```

Read these relations with `Query.from` without demanding the function. Install a view to observe in-flight work. Logical and physical call IDs are UUIDs.

| Relation | Columns and meaning |
| --- | --- |
| `F.logicalCalls` | `logicalCallId`, representative `input`, `memoKey`, `status`, `outcome`. Only `succeeded` and `failed` have `Some(Result)`. `queued`, `running`, `suspended`, `retrying` and `indeterminate` have `None`. |
| `F.physicalCalls` | `physicalCallId`, `status` (`running`, `completed`, `indeterminate`), `authorizedAt` and optional `completedAt` (UTC). A reported suspension completes the physical invocation. |
| `F.attempts` | `logicalCallId`, `physicalCallId`, one-based `attempt`, `result` (`Option<Result<Output, Error>>`). One row per input per invocation. Running, suspended and unanswered invocations have `None`. A retryable failure has `Some` even before a terminal outcome. |
| `F.dependencies` | `parentLogicalCallId`, parent `physicalCallId`, `childLogicalCallId` and child `functionId` for requests recorded on suspension. Different requested inputs can share a child ID. |

Count physical rows for worker invocations, distinct `(logicalCallId, attempt)` pairs for attempts, and logical rows for unique questions. Inside `run`, `yield* Execution` from `@tractorbeam/sdk` provides the current `physicalCallId` and a nonempty `attempts` array of `{ logicalCallId, attempt }` in input order.
