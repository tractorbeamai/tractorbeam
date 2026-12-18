# Fn

A **function**, or `Fn`, maps one input value to one output value with your code. A query calls it with `.call`. The engine decides when to run it and records the outcome, so every row that needs the same answer shares one call.

## Declare and implement

`Fn.make` takes the schemas and, optionally, the implementation:

```ts
const Classify = Fn.make("Classify", {
  input: Schema.String,
  output: Reason,
  run: (message) => Model.use((model) => model.classify(message)),
});
```

`run` returns an Effect. Its requirements, such as `Model`, become requirements of `Classify.Live`, and the engine layer passes them on, so TypeScript reports any service you forget to provide.

Leave out `run` to declare the function's contract alone, and implement it where it runs. `implement` returns a new value with `Live`; the declaration stays unimplemented.

```ts
const Embed = Fn.make("Embed", {
  input: Schema.String,
  output: Schema.Array(Schema.Finite),
});

const EmbedLive = Embed.implement((text) => Effect.succeed([text.length]));
```

List the declaration or an implementation in the [Pipeline](pipeline.md). An engine given the pipeline directly needs implementations. To host implementations separately, pass them to a [Worker](worker.md).

## Declaration options

| Option   | Default         | Meaning                                                      |
| -------- | --------------- | ------------------------------------------------------------ |
| `input`  | required        | Schema of the argument.                                      |
| `output` | required        | Schema of the result.                                        |
| `error`  | `Schema.Never`  | Schema of typed failures `run` may return.                   |
| `key`    | the whole input | Top-level input fields that identify interchangeable calls.  |
| `memo`   | `true`          | Keep the outcome after the last row that needs it goes away. |

## Implementation options

Pass these to `Fn.make` alongside `run`, or to `implement` as an object.

| Option | Default | Meaning |
| --- | --- | --- |
| `run` | required | `(input) => Effect`, or `(inputs) => Effect` with `batch`. |
| `execution` | `"durable"` | `"recomputable"` promises the same outcome for every call with the same key. |
| `batch` | none | `{ maxSize, maxWait, key? }`. `run` then receives a non-empty array and returns one output per input, in order. |
| `resources` | none | [Resources](engines.md#resources-and-scheduling-are-experimental) a call must acquire before it runs. |
| `timeout` | none | The current engines ignore it. |
| `retry` | none | `{ maxAttempts, initialDelay?, maxDelay?, multiplier? }`. The current engines ignore it. |

## Call it from a query

`.call` takes an expression and returns an expression of the output type. Use it anywhere a query takes an expression:

```ts
const reasons = Query.from(Failures).select((f) => ({
  traceId: f.traceId,
  reason: Classify.call(f.message),
}));
```

Pass the row itself to call with the whole row, as in `DecodeTrace.call(d)` in [examples/Analytics.ts](../../examples/Analytics.ts).

A row whose call has not completed successfully is left out of the result. That covers a typed failure too: the current engines record it as the outcome, don't call the function again for that key, and leave its rows out.

## Keys decide which calls are shared

Calls with equal keys within one function share a single call and its outcome, including a call still running. Different functions never share calls, even with equal inputs. Three rows with the same message produce one call and three output rows.

By default the key is the whole input. `key` lists top-level input fields instead. Include anything whose change should produce a fresh answer, such as a model name:

```ts
const Summarize = Fn.make("Summarize", {
  input: Schema.Struct({ model: Schema.String, text: Schema.String, requestId: Schema.String }),
  output: Schema.String,
  key: ["model", "text"],
  run: ({ text }) => Effect.succeed(text.slice(0, 40)),
});
```

`key: []` makes every input interchangeable. To ask the same question several times on purpose, put a distinct sample or event ID in the key.

## Memo keeps outcomes after demand ends

With `memo: true`, the engine keeps a durable outcome after the last row that needs it is gone, and reuses it if the key comes back. With `memo: false`, calls are shared only while some row needs the key; when it returns later, the function runs again.

## Durable or recomputable

A durable function's outcome is an observation the engine keeps, because running it again could give a different answer: a model call, a read of current state, a clock. This is the default.

Declare `execution: "recomputable"` only when every call with the same key gives the same value or typed failure and running it again is safe, such as decoding immutable bytes. The engine may then run it again instead of storing its outcome. TypeScript cannot check this promise.

## Batch calls

With `batch`, `run` receives several inputs and returns one output per input, in the same order:

```ts
const EmbedBatch = Fn.make("EmbedBatch", {
  input: Schema.String,
  output: Schema.Array(Schema.Finite),
  batch: { maxSize: 128, maxWait: "100 millis" },
  run: (texts) => Effect.succeed(texts.map((text) => [text.length])),
});
```

`batch.key` lists input fields that must be equal for inputs to share a batch. A batch groups independent calls for transport; each output must depend only on its own input, because a retry can regroup inputs. The current engines form batches from the calls one evaluation needs at once and ignore `maxWait`.

## The execution context

Inside `run`, the `Execution` service describes the current physical call: `physicalCallId`, `logicalCallIds` (one per input, in input order) and `attempt`.

```ts
const Traced = Fn.make("Traced", {
  input: Schema.String,
  output: Schema.String,
  run: (text) => Effect.map(Execution, ({ attempt }) => `${text}#${attempt}`),
});
```
