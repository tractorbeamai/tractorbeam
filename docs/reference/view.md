# View

A **view** gives a finished [query](query.md) a name in the pipeline. Other queries read it with `Query.from`, and the engine keeps its result, so you can `snapshot` and `subscribe` to it.

```ts
const Timeouts = View.make("Timeouts", {
  query: Query.from(Failures)
    .where((f) => eq(Classify.call(f.message), "timeout"))
    .select((f) => ({ traceId: f.traceId, message: f.message })),
});
```

List it in the pipeline's `views`, even when nothing reads it:

```ts
const WithViews = Pipeline.make("WithViews", {
  inboxes: [Failures],
  functions: [Classify],
  views: [Timeouts],
  outboxes: [],
});
```

## Read a view

Build on a view like an inbox:

```ts
const timeoutCount = Query.from(Timeouts).aggregate(() => ({ timeouts: count() }));
```

Snapshot it, or subscribe to it, with its `query`:

```ts
const readTimeouts = Effect.gen(function* () {
  const pipeline = yield* WithViews;
  const { rows } = yield* pipeline.snapshot(Timeouts.query);
  return rows;
});
```

A view can read other views. The engine evaluates them in dependency order and rejects a cycle when it registers the pipeline.

## Declare the published schema

By default the view's rows have the query's schema. Pass `schema` to publish a wider type instead. The query's rows must be assignable to it, with the same columns:

```ts
const Labeled = View.make("Labeled", {
  schema: Schema.Struct({ traceId: Schema.String, reason: Schema.String }),
  query: Query.from(Failures).select((f) => ({
    traceId: f.traceId,
    reason: Classify.call(f.message),
  })),
});
```

Here the query infers `reason` as `"timeout" | "other"`, and the view publishes it as `string`.
