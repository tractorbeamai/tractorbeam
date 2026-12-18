import { SqliteClient } from "@effect/sql-sqlite-node";
import { layerMemory, SqlPipelineEngine } from "@tractorbeam/engine";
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

const Live = Engine.pipe(Layer.provide(ModelTest));

const demo = Effect.gen(function* () {
  const handle = yield* AgentAnalytics.register("v1");
  const deliveries = yield* Deliveries;

  yield* Stream.runForEach(deliveries, (delivery) =>
    handle.append(Deliveries, delivery.id, [delivery]),
  );

  const failures = yield* handle.collect(
    FailedTraces.select((t) => ({ traceId: t.id, duration: t.durationMs })),
  );

  yield* Effect.log(failures);
  const snapshot = yield* handle.snapshot(analysisRows);
  yield* Effect.log(snapshot.rows);
});

await Effect.runPromise(demo.pipe(Effect.provide(Layer.merge(LocalInbox, Live))));
