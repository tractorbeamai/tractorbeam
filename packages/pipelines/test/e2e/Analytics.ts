import { Query, Worker } from "@tractorbeam/pipelines";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import {
  AgentAnalytics,
  Analyses,
  AnalyzeTrace,
  DecodeTrace,
  Deliveries,
  Embeddings,
  EmbeddingsLive,
  Investigations,
} from "../../../../examples/analytics/src/Analytics.ts";

export { AgentAnalytics, ModelTest } from "../../../../examples/analytics/src/Analytics.ts";

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const print = (event: unknown) =>
  encode(event).pipe(
    Effect.orDie,
    Effect.flatMap((line) => Console.log(line)),
  );

export const worker = Worker.make(
  DecodeTrace,
  AnalyzeTrace,
  EmbeddingsLive,
  Investigations.toLayer(({ deliveryId, changes }) => print({ deliveryId, changes })),
);

const trace = Effect.fnUntraced(function* (
  id: string,
  offset: bigint,
  messages: string,
  durationMs: number,
) {
  const body = yield* encode({ id, status: "failed", durationMs, messages });
  return {
    id,
    offset,
    endpoint: "traces",
    event: "trace",
    body: new TextEncoder().encode(body),
  };
});

export const run = Effect.gen(function* () {
  const pipeline = yield* AgentAnalytics;

  const first = [
    yield* trace("a", 1n, "Request timed out", 1500),
    yield* trace("b", 2n, "Permission denied", 50),
  ];

  const next = [yield* trace("c", 3n, "Request timed out", 2000)];

  for (const page of [first, first, next]) {
    yield* pipeline.evaluate(Deliveries.insert(page), { id: page[0]!.id });
  }

  const { rows } = yield* pipeline.snapshot(Analyses);
  const embeddings = yield* pipeline.snapshot(Embeddings);

  const attempts = yield* pipeline.evaluate(
    Query.from(AnalyzeTrace.physicalCalls)
      .unnest((p) => ({ call: p.calls }))
      .select((p) => ({ attempt: p.call.attempt })),
  );

  // An insert is done once its changes are in the outbox. Wait for the writes too.
  yield* pipeline
    .evaluate(Query.from(Investigations.deliveries).select((d) => ({ tag: d.status._tag })))
    .pipe(
      Effect.repeat({
        schedule: Schedule.spaced("10 millis"),
        until: (deliveries) => deliveries.every(({ tag }) => tag === "Succeeded"),
      }),
    );

  yield* print({ rows, embeddings: embeddings.rows, attempts });
});
