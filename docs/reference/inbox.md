# Inbox

An **inbox** is an append-only relation of immutable facts. Rows enter through `send` on the [Pipeline](pipeline.md), in batches with an ID, and never change afterwards. To model an update or a deletion, append a new fact and derive the current state with a query, such as [`latestBy`](query.md#latestby).

## Declare an inbox

```ts
const Failures = Inbox.make("Failures", {
  schema: Schema.Struct({ traceId: Schema.String, message: Schema.String }),
});
```

`schema` is an Effect `Schema.Struct`. The engine validates each appended row against it. The local engines store plain data: strings, finite numbers, booleans, `null`, arrays, plain objects, `bigint` and `Uint8Array`. Any other value, such as `NaN` or a `Date`, fails the append with `EngineError`.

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

Decode the bytes with a [Fn](fn.md) in a query, so a decoder change can replay the stored deliveries. Declare it `recomputable`, because decoding the same bytes always gives the same answer. [examples/analytics/Analytics.ts](../../examples/analytics/Analytics.ts) decodes traces this way.

The SDK does not yet receive HTTP requests, verify signatures or persist deliveries before acknowledging them. You supply the stream.
