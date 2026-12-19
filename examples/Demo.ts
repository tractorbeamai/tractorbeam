import { SqliteClient } from "@effect/sql-sqlite-node";
import { layerMemory } from "@tractorbeam/engine";
import { SqlPipelineEngine } from "@tractorbeam/engine-sql";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import {
  AgentAnalytics,
  AnalyticsWorker,
  Deliveries,
  FailedTraces,
  LocalInbox,
  ModelTest,
  analysisRows,
} from "./Analytics.ts";

const filename = process.argv[2];

const Engine = filename
  ? SqlPipelineEngine.layer(AnalyticsWorker).pipe(Layer.provide(SqliteClient.layer({ filename })))
  : layerMemory(AnalyticsWorker);

const Live = AgentAnalytics.layer.pipe(Layer.provide(Engine), Layer.provide(ModelTest));

const demo = Effect.gen(function* () {
  const analytics = yield* AgentAnalytics;
  const deliveries = yield* Deliveries;

  yield* Stream.runForEach(deliveries, (delivery) =>
    analytics.append(Deliveries, delivery.id, [delivery]),
  );

  const failures = yield* analytics.collect(
    FailedTraces.select((t) => ({ traceId: t.id, duration: t.durationMs })),
  );

  yield* Effect.log(failures);
  const snapshot = yield* analytics.snapshot(analysisRows);
  yield* Effect.log(snapshot.rows);
});

await Effect.runPromise(demo.pipe(Effect.provide(Layer.merge(LocalInbox, Live))));
