import { SqliteClient } from "@effect/sql-sqlite-node";
import { LocalPipelineEngine } from "@tractorbeam/sdk";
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
  Analyses,
} from "./Analytics.ts";

const filename = process.argv[2];

const Engine = filename
  ? LocalPipelineEngine.layerSql(AnalyticsWorker).pipe(
      Layer.provide(SqliteClient.layer({ filename })),
    )
  : LocalPipelineEngine.layerMemory(AnalyticsWorker);

const Live = AgentAnalytics.layer.pipe(Layer.provide(Engine), Layer.provide(ModelTest));

const demo = Effect.gen(function* () {
  const analytics = yield* AgentAnalytics;
  const deliveries = yield* Deliveries;

  yield* Stream.runForEach(deliveries, (delivery) =>
    analytics.evaluate(Deliveries.insert([delivery]), { id: delivery.id }),
  );

  const failures = yield* analytics.evaluate(
    FailedTraces.select((t) => ({ traceId: t.id, duration: t.durationMs })),
  );

  yield* Effect.log(failures);
  const snapshot = yield* analytics.snapshot(Analyses);
  yield* Effect.log(snapshot.rows);
});

await Effect.runPromise(demo.pipe(Effect.provide(Layer.merge(LocalInbox, Live))));
