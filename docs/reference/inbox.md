# Inbox

An **inbox** stores the facts your application receives. Declare the shape of one row or let Tractorbeam infer it from [initial rows](#include-initial-rows). You can [insert more rows](pipeline.md#insert-a-batch) as they arrive.

The history is append-only. For example, if an issue closes, you can keep both the notification that opened it and the one that closed it. To show only its [current state](../concepts/time-and-changing-data.md), use a query such as [`distinctOn`](query.md#distincton).

## Declare an inbox

For a failure dashboard, keep the message you want to classify and the trace ID you'll need to find the original session:

```ts
const Failures = Inbox.make("Failures", {
  schema: Schema.Struct({ traceId: Schema.String, message: Schema.String }),
});
```

`schema` is an Effect `Schema.Struct`. Pass the typed values to `Failures.insert(rows)`. For example, if a field uses `Schema.NumberFromString`, pass a number. Decode text from a source before inserting it.

Use plain objects, arrays, strings, finite numbers, booleans, `null`, `bigint` and `Uint8Array`. The local engine also accepts valid `Date` values, Effect `Option`, `Result` and UTC `DateTime` values, and instances of `Schema.Class` and `Schema.TaggedError`. A `NaN` or an instance of any other class fails the append with `EngineError`.

Every column needs a value in every row. `Inbox.make` rejects `Schema.optional` and `Schema.optionalKey` columns. Declare the column with `Schema.NullOr` and insert `null` when there's nothing to record, so `isNull` and `isNotNull` can find it.

Fields inside an object column can be optional. A query reads one you leave out as `null`, so its type is nullable and `isNull` finds it. For example, a session that reports `{ model: "small" }` without its optional `tokens` gives `null` for `session.tokens`. Selecting the whole object leaves the field out, as you inserted it. If a field accepts both `undefined` and `null`, the engine stores `undefined` as `null`, so queries and functions see `null`.

## Include initial rows

To try the dashboard before you connect a live source, put sample failures in `initial`:

```ts
const Failures = Inbox.make("Failures", {
  initial: [
    { traceId: "a", message: "Request timed out" },
    { traceId: "b", message: "Permission denied" },
  ],
});
```

Both columns accept any string, so you can append a new message with `Failures.insert`. Tractorbeam infers each column from all the rows. For example, `null` and `3` in the same column give you `number | null`.

Use a nonempty list with the same columns in every row. Inference covers strings, finite numbers, booleans, `bigint`, `Uint8Array` and `null`. Supply `schema` alongside `initial` for nested values, an empty list, a stream source or types the sample doesn't show.

Building the pipeline layer inserts the rows before your first query. This can trigger work for views and outboxes. With `key`, initial rows and later inserts share the same keys. Without `key`, each initial row keeps its place by array index across restarts. You can extend the list at the end. Editing or removing an entry won't replace or remove stored rows.

## Identify a record

If a source can resend a failure, give `key` a function that returns the same string each time you receive that event. Here each trace reports one failure:

```ts
const Failures = Inbox.make("Failures", {
  schema: Schema.Struct({ traceId: Schema.String, message: Schema.String }),
  key: (row) => row.traceId,
});
```

If the first insert contains traces `a` and `b` and the next contains `b` and `c`, the inbox holds three failures. The first row for each key wins within a pipeline and inbox, even when a key repeats in the same insert. Without `key`, the inbox keeps all four occurrences. Equal messages alone never collapse two failures.

Choose a key that identifies one event. If a trace can report several failures, use a failure ID. For changing records, include the revision in the key, for example `key: (row) => JSON.stringify([row.id, row.revision])`. A correction needs its own key. Derive the [current state](../changes.md) from the history.

## Read from a source

If your data arrives as an Effect stream, pass it as `from` to get a `Live` layer for the inbox service. Reading the stream and appending rows are separate operations so you can choose how many rows to send together.

Here `yield* Seeded` gives you the stream. `Stream.runForEach` reads it and inserts one row at a time:

```ts
const Seeded = Inbox.make("Seeded", {
  schema: Schema.Struct({ traceId: Schema.String, message: Schema.String }),
  key: (row) => row.traceId,
  from: Stream.make({ traceId: "a", message: "Request timed out" }),
});

const Ingest = Pipeline.make("Ingest", { inboxes: [Seeded] });

const forward = Effect.gen(function* () {
  const ingest = yield* Ingest;
  const rows = yield* Seeded;
  yield* Stream.runForEach(rows, (row) => ingest.evaluate(Seeded.insert([row])));
}).pipe(Effect.provide(Seeded.Live));
```

If the source depends on where you deploy, omit `from`. `Inbox.make` returns the same service with a `layer(stream)` function so you can supply the stream later. A stream failure surfaces as `InboxError`, with the inbox name.

Run `npm install` and `npm run dev` in a copy of `examples/analytics` to see a [local stream](../../examples/analytics/src/Demo.ts) feed a pipeline. Pass a SQLite filename with `npm run dev -- analytics.db` to keep the results.

## Receive webhooks

Once you acknowledge a webhook, the provider may never send it again. Your application needs to receive the HTTP request, verify the signature and store the delivery durably before acknowledging it.

`Inbox.webhook` reads the stream of deliveries you supply. It doesn't start an HTTP server.

Each raw delivery uses the `Inbox.Delivery` schema:

| Field      | Type         | Meaning                                                         |
| ---------- | ------------ | --------------------------------------------------------------- |
| `endpoint` | `string`     | The endpoint that received the delivery.                        |
| `id`       | `string`     | The provider's delivery ID.                                     |
| `offset`   | `bigint`     | Receipt order. It orders arrival, not the provider's revisions. |
| `event`    | `string`     | The provider's event name.                                      |
| `body`     | `Uint8Array` | The original bytes.                                             |

A **Connection** names one account's client, so two accounts can use the same client type without sharing an inbox. Declare one with `Connection.make`, then the inbox:

```ts
const Telemetry = Connection.make("Telemetry", Inbox.Webhooks);
const Deliveries = Inbox.webhook("Deliveries", Telemetry);
```

`Inbox.Webhooks` is a client with a `deliveries` stream. Provide the connection with a layer, then `Deliveries.Live` streams its deliveries:

```ts
const TelemetryLive = Layer.succeed(Telemetry, {
  deliveries: Stream.make({
    endpoint: "traces",
    id: "delivery-1",
    offset: 1n,
    event: "trace",
    body: new TextEncoder().encode('{"id":"t1"}'),
  }),
});

const DeliveriesLive = Deliveries.Live.pipe(Layer.provide(TelemetryLive));
```

Decode the bytes with a [Fn](fn.md) in a query. Set `deterministic: true` when decoding the same delivery always gives the same answer and is safe to repeat. [examples/analytics/src/Analytics.ts](../../examples/analytics/src/Analytics.ts) decodes traces this way.

`Inbox.webhook` uses the endpoint and delivery ID together as the record key. Two endpoints can safely use the same delivery ID.

## Follow GitHub issues

The [triage example](../../examples/github-triage/src/Triage.ts) builds an open issue backlog from sample GitHub webhooks. With Node.js 24 or later, run `npm install` and `npm run dev` in `examples/github-triage`. You don't need GitHub credentials.

Watch the backlog after each delivery. Two issues open, an edit replaces the first title, then a closure and a deletion leave the backlog empty. The inbox keeps all five deliveries.

`Backlog` uses [`distinctOn`](query.md#distincton) to choose the highest receipt offset for each issue **before** filtering for open issues. Filtering first would discard the closure and deletion, leaving both earlier issues visible.

The example reads each issue from the webhook body. If deliveries arrive out of order or go missing, the backlog can differ from GitHub's current state.
