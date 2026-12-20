# Inbox

An **inbox** keeps the facts your application receives. Send a booking and its cancellation as two rows so you can answer both “What happened?” and “Is the tour still booked?” Rows enter through `send` on the [pipeline](pipeline.md) in batches with an ID. You can append rows but can't edit them. Derive current state with a query such as [`latestBy`](query.md#latestby).

## Declare an inbox

```ts
const Failures = Inbox.make("Failures", {
  schema: Schema.Struct({ traceId: Schema.String, message: Schema.String }),
});
```

`schema` is an Effect `Schema.Struct`. Pass the typed values to `send`. For example, if a field uses `Schema.NumberFromString`, send a number. Decode text from a source before sending it.

Use plain objects, arrays, strings, finite numbers, booleans, `null`, `bigint` and `Uint8Array`. `LocalPipelineEngine` also recognizes Effect `Option`, `Result` and UTC `DateTime` values. A `NaN` or JavaScript `Date` fails the append with `EngineError`.

## Choose a batch ID

Use an ID you can reproduce after a lost reply. Within a pipeline and inbox, the first accepted batch wins. Sending different rows with that ID won't correct it. Append a new batch and derive the [current state](../changes.md) from the history.

## Read from a source

An inbox is also an Effect service that streams rows from a source. Pass `from` to get a `Live` layer for that stream. Reading the stream does not append anything: run it and call `send` for each batch.

```ts
const Seeded = Inbox.make("Seeded", {
  schema: Schema.Struct({ traceId: Schema.String, message: Schema.String }),
  from: Stream.make({ traceId: "a", message: "Request timed out" }),
});

const Ingest = Pipeline.make("Ingest", { inboxes: [Seeded], functions: [], outboxes: [] });

const forward = Effect.gen(function* () {
  const ingest = yield* Ingest;
  const rows = yield* Seeded;
  yield* Stream.runForEach(rows, (row) => ingest.send(Seeded, row.traceId, [row]));
}).pipe(Effect.provide(Seeded.Live));
```

`Inbox.make` without `from` returns the same service with a `layer(stream)` function, so a deployment can bind the stream later. A stream failure surfaces as `InboxError`, with the inbox name.

Run `node examples/analytics/Demo.ts` from the repository root to see a [local stream](../../examples/analytics/Demo.ts) feed a pipeline. Pass a SQLite filename as the first argument to keep the results.

## Receive webhooks

A webhook inbox stores raw deliveries. Its rows use the `Inbox.Delivery` schema:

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

Decode the bytes with a [Fn](fn.md) in a query. Set `deterministic: true` when decoding the same delivery always gives the same answer and is safe to repeat. [examples/analytics/Analytics.ts](../../examples/analytics/Analytics.ts) decodes traces this way.

You supply the stream. Your HTTP receiver must verify signatures and store the delivery durably before acknowledging it. If several endpoints share the inbox, include the endpoint in your batch ID so two providers can safely use the same delivery ID.

## Follow GitHub issues

The [triage example](../../examples/github-triage/Triage.ts) uses `@tractorbeam/connect-github` to keep an open issue backlog. `GitHub.make("Work")` names the connection. Supply a `deliveries` stream and a `getIssue(nodeId)` Effect for that account.

```ts
const Work = GitHub.make("Work");
const github = GitHub.issues(Work);
const Triage = Pipeline.make("Triage", { ...github.members, outboxes: [] });
```

Forward deliveries to `Triage.inboxes[0]` as in the stream example above. Read `github.Issues` for each issue's `id`, `title` and `state`. The connector chooses the highest receipt offset per issue before filtering deletions. Otherwise a deletion would leave the previous open issue visible.

The read uses the endpoint, delivery ID and issue ID as input. A new edit can fetch a fresh title even when the issue ID stays the same. You see GitHub's state at fetch time. Missed notifications and out-of-order arrivals can leave this view out of date.
