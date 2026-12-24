# View

When someone opens a dashboard, you may want to show the failures you've already classified while the latest messages are still being processed. A **view** gives a [query](query.md) result a name and asks the engine to keep it current. You can read the available rows immediately and subscribe to changes as more answers arrive.

That choice affects [how much work you pay for](../concepts/when-queries-run.md). The engine runs the functions a registered view needs even when nobody reads it. For an occasional read, [run the query directly](pipeline.md#run-a-query). To deliver changes to another system, use an [outbox](outbox.md).

## Declare a view

Pass a name and a query to `View.make`. For example, keep the sessions that timed out from [Getting started](../getting-started.md):

```ts
const classified = Query.from(Failures).select((f) => ({
  traceId: f.traceId,
  reason: Classify.call(f.message),
}));

const timeouts = Query.from(classified)
  .where((f) => eq(f.reason, "timeout"))
  .select((f) => ({ traceId: f.traceId, reason: f.reason }));

const Timeouts = View.make("Timeouts", { query: timeouts });
```

## Register a view

`View.make` describes the result. To have the engine start maintaining it when the pipeline runs, list `Timeouts` in the pipeline's `views`:

```ts
const WithViews = Pipeline.make("WithViews", {
  inboxes: [Failures],
  functions: [Classify],
  views: [Timeouts],
});
```

## Read a view

`snapshot` returns the rows available now. If you [insert a failure](pipeline.md#insert-a-batch) with `wait: false`, it might be missing because `Classify` hasn't answered yet. To include processing through that batch, run `yield* evaluation` first or use the default `wait: true` when inserting.

```ts
const readTimeouts = Effect.gen(function* () {
  const pipeline = yield* WithViews;
  return yield* pipeline.snapshot(Timeouts);
});
```

## Follow changes

Each snapshot includes a `cursor` that marks the version you read. Pass it to [subscribe](pipeline.md#subscribe) so that even a classification that finishes between the two calls can appear in your updates:

```ts
const follow = Effect.gen(function* () {
  const pipeline = yield* WithViews;
  const { rows, cursor } = yield* pipeline.snapshot(Timeouts);
  return { rows, updates: pipeline.subscribe(Timeouts, cursor) };
});
```

Start with `rows` and consume `updates` while the pipeline is running. Each frame tells you which rows to add or remove, so you don't have to fetch the whole list again. See [Follow changes to a query result](../changes.md) for how to apply each frame.

## Query a view

If the dashboard needs both the list of affected traces and a count, build the count from `Timeouts` so the two use the same filter:

```ts
const timeoutCount = Query.from(Timeouts).aggregate(() => ({ timeouts: count() }));
```

`timeoutCount` counts matching rows, even when several traces share a classification. You can run it directly or register it as another view. The engine evaluates views in dependency order and rejects a cycle when it registers the pipeline.

## Declare the published schema

By default a view exposes exactly the schema the query infers. Here `classified` names the classification `reason` and the filter in `timeouts` keeps only `"timeout"`. TypeScript knows a reader will never see another label:

```ts
type Timeout = typeof Timeouts.schema.Type;
// { readonly traceId: string; readonly reason: "timeout" }
```

If you expect to include other reasons later, you may want readers to handle any string from the start. Pass `schema` to publish a wider type. The query's rows must be assignable to it, with the same columns:

```ts
const Labeled = View.make("Labeled", {
  schema: Schema.Struct({ traceId: Schema.String, reason: Schema.String }),
  query: timeouts,
});

type Label = typeof Labeled.schema.Type;
// { readonly traceId: string; readonly reason: string }
```

Both views return the same rows. Code that reads `Labeled` sees `reason` as `string`, so it can handle new labels without depending on the query's current filter.
