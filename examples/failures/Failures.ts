import { SqliteClient } from "@effect/sql-sqlite-node";
import {
  count,
  eq,
  Fn,
  Inbox,
  LocalPipelineEngine,
  Outbox,
  Pipeline,
  Query,
  View,
} from "@tractorbeam/sdk";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const Failures = Inbox.make("Failures", {
  schema: Schema.Struct({ traceId: Schema.String, message: Schema.String }),
});

const Reason = Schema.Literals(["timeout", "other"]);

class Model extends Context.Service<
  Model,
  { classify: (message: string) => Promise<typeof Reason.Type> }
>()("@tractorbeam/examples/failures/Failures/Model") {}

const Classify = Fn.make("Classify", {
  input: Schema.String,
  output: Reason,
  error: Schema.String,
  run: (message) =>
    Model.use((model) =>
      Effect.tryPromise({
        try: () => model.classify(message),
        catch: () => "Classification failed",
      }).pipe(Effect.tap(() => Console.log("classify", message))),
    ),
});

const totals = Query.from(Failures)
  .groupBy((f) => ({ reason: Classify.call(f.message) }))
  .aggregate(() => ({ failures: count() }));

const Totals = View.make("Totals", { query: totals });

const Metrics = Outbox.make("Metrics", {
  query: totals,
  to: ({ deliveryId, changes }) => Console.log("deliver", deliveryId, changes),
});

const Analytics = Pipeline.make("Analytics", {
  inboxes: [Failures],
  functions: [Classify],
  views: [Totals],
  outboxes: [Metrics],
});

const program = Effect.gen(function* () {
  const analytics = yield* Analytics;

  const page = [
    { traceId: "a", message: "Request timed out" },
    { traceId: "b", message: "Permission denied" },
  ];

  const first = yield* analytics.send(Failures, "page-1", page);
  yield* first.await;
  yield* analytics.send(Failures, "page-1", page);

  const second = yield* analytics.send(Failures, "page-2", [
    { traceId: "c", message: "Request timed out" },
  ]);

  yield* second.await;
  const { rows } = yield* analytics.snapshot(Totals);
  yield* Console.log("totals", rows);

  const timeouts = yield* analytics.query(
    Query.from(Failures)
      .where((f) => eq(Classify.call(f.message), "timeout"))
      .select((f) => ({ traceId: f.traceId })),
  );

  yield* Console.log("timeouts", timeouts);
});

const ModelLive = Layer.succeed(Model, {
  classify: (message) => Promise.resolve(message.includes("timed out") ? "timeout" : "other"),
});

const filename = process.argv[2];

const Engine = filename
  ? LocalPipelineEngine.layerSql(Analytics).pipe(Layer.provide(SqliteClient.layer({ filename })))
  : LocalPipelineEngine.layerMemory(Analytics);

const Live = Engine.pipe(Layer.provide(ModelLive));

await Effect.runPromise(program.pipe(Effect.provide(Live)));
