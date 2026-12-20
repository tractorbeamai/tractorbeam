# View

A **view** is a named [query](query.md) result that the engine keeps current. Use one when a dashboard needs the latest counts as soon as it opens. You pay for any classifications the view needs even while the dashboard is closed.

If you only want to reuse a query definition, pass the TypeScript value to `Query.from(query)`. If you need to notify another system whenever the count changes, use an [outbox](outbox.md).

## Infer the row type

Using `Failures` and `Classify` from [Getting started](../getting-started.md), name the classification with `extend` so `where` can narrow it:

```ts
const classified = Query.from(Failures).extend((f) => ({ reason: Classify.call(f.message) }));
const timeouts = classified
  .where((f) => eq(f.reason, "timeout"))
  .select((f) => ({ traceId: f.traceId, reason: f.reason }));

const Timeouts = View.make("Timeouts", { query: timeouts });
type Timeout = typeof Timeouts.schema.Type;
// { readonly traceId: string; readonly reason: "timeout" }
```

## Register a view

List the view in the pipeline's `views`, even when nothing reads it:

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

Pass the view itself to `snapshot` for all current rows:

```ts
const readTimeouts = Effect.gen(function* () {
  const pipeline = yield* WithViews;
  const { rows } = yield* pipeline.snapshot(Timeouts);
  return rows;
});
```

To follow later changes, pass the snapshot's `frontier` to [subscribe](pipeline.md#subscribe). See [Changing results](../changes.md) for an example that applies a removal.

A view can read other views. The engine evaluates them in dependency order and rejects a cycle when it registers the pipeline.

## Declare the published schema

By default the view's rows have the query's schema. Pass `schema` to publish a wider type instead. The query's rows must be assignable to it, with the same columns:

```ts
const Labeled = View.make("Labeled", {
  schema: Schema.Struct({ traceId: Schema.String, reason: Schema.String }),
  query: timeouts,
});

type Label = typeof Labeled.schema.Type;
// { readonly traceId: string; readonly reason: string }
```

Both views return the same rows. Code that reads `Labeled` sees `reason` as `string`, so it can handle new labels without depending on the query's current filter.
