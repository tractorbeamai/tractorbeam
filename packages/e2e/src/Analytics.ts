import { Fn, Inbox, Outbox, Pipeline, Query } from "@tractorbeam/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Model, print, Reason } from "./Handlers.ts";

const Failures = Inbox.make("Failures", {
  schema: Schema.Struct({ traceId: Schema.String, message: Schema.String }),
});

const Classify = Fn.make("Classify", {
  input: Schema.String,
  output: Reason,
  run: (message) => Model.use((model) => model.classify(message)),
});

const totals = Query.from(Failures)
  .groupBy((f) => ({ reason: Classify.call(f.message) }))
  .aggregate(() => ({ failures: Query.count() }));

const Metrics = Outbox.make("Metrics", { query: totals.materialize() });

export const Analytics = Pipeline.make("Analytics", {
  inboxes: [Failures],
  functions: [Classify],
  outboxes: [Metrics.implement(({ deliveryId, changes }) => print({ deliveryId, changes }))],
});

export const run = Effect.gen(function* () {
  const pipeline = yield* Analytics.register("v1");

  const first = [
    { traceId: "a", message: "Request timed out" },
    { traceId: "b", message: "Permission denied" },
  ];

  yield* pipeline.append(Failures, "page-1", first);
  yield* pipeline.append(Failures, "page-1", first);
  yield* pipeline.append(Failures, "page-2", [{ traceId: "c", message: "Request timed out" }]);
  const { rows } = yield* pipeline.snapshot(totals);
  yield* print({ rows });
});
