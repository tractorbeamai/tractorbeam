import { SqliteClient } from "@effect/sql-sqlite-node";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { Engine, LocalEngine, SqlDatabase } from "tractorbeam-effect-draft";

import { AgentAnalytics, Deliveries, LocalInbox, LocalWorker, analysisRows } from "./Analytics.ts";

const Live = LocalEngine.layer(AgentAnalytics, "v1").pipe(
  Layer.provide(LocalWorker),
  Layer.provide(SqlDatabase.layer),
  Layer.provide(SqliteClient.layer({ filename: process.argv[2] ?? ":memory:" })),
);

const demo = Effect.gen(function* () {
  const engine = yield* Engine.Engine;
  const deliveries = yield* Deliveries;

  yield* Stream.runForEach(deliveries, (delta) =>
    Effect.forEach(
      delta,
      ([delivery, weight]) => engine.append(Deliveries, delivery.id, [[delivery, weight]]),
      { discard: true, concurrency: 1 },
    ),
  );

  const snapshot = yield* engine.snapshot(analysisRows);
  yield* Effect.log(snapshot.rows);
});

await Effect.runPromise(demo.pipe(Effect.provide(Layer.merge(LocalInbox, Live))));
