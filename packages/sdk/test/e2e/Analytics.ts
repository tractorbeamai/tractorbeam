import { Query, Worker } from "@tractorbeam/sdk";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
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
} from "../../../../examples/analytics/Analytics.ts";

export { AgentAnalytics, ModelTest } from "../../../../examples/analytics/Analytics.ts";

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
    const receipt = yield* pipeline.send(Deliveries, page[0]!.id, page);
    yield* receipt.await;
  }

  const { rows } = yield* pipeline.snapshot(Analyses);
  const embeddings = yield* pipeline.snapshot(Embeddings);

  const attempts = yield* pipeline.query(
    Query.from(AnalyzeTrace.physicalCalls)
      .unnest((p) => ({ call: p.calls }))
      .select((p) => ({ attempt: p.call.attempt })),
  );

  yield* print({ rows, embeddings: embeddings.rows, attempts });
});
