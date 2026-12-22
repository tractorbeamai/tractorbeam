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
} from "@tractorbeam/pipelines";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

const Failures = Inbox.make("Failures", {
  schema: Schema.Struct({ traceId: Schema.String, message: Schema.String }),
});

const Reason = Schema.Literals(["timeout", "other"]);

class Model extends Context.Service<
  Model,
  { classify: (message: string) => Promise<typeof Reason.Type> }
>()("@tractorbeam/example-failures/Failures/Model") {}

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

  yield* analytics.evaluate(Failures.insert(page), { id: "page-1" });
  yield* analytics.evaluate(Failures.insert(page), { id: "page-1" });

  yield* analytics.evaluate(Failures.insert([{ traceId: "c", message: "Request timed out" }]), {
    id: "page-2",
  });

  const { rows } = yield* analytics.snapshot(Totals);
  yield* Console.log("totals", rows);

  const timeouts = yield* analytics.evaluate(
    Query.from(Failures)
      .where((f) => eq(Classify.call(f.message), "timeout"))
      .select((f) => ({ traceId: f.traceId })),
  );

  yield* Console.log("timeouts", timeouts);

  // An insert finishes once its changes are in the outbox. Let the writes finish before exiting.
  yield* analytics
    .evaluate(Query.from(Metrics.deliveries).select((d) => ({ tag: d.status._tag })))
    .pipe(
      Effect.repeat({
        schedule: Schedule.spaced("10 millis"),
        until: (rows) => rows.every(({ tag }) => tag === "Succeeded"),
      }),
    );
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
