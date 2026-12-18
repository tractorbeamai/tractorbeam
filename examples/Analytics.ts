import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  Connection,
  eq,
  Fn,
  gt,
  Pipeline,
  Query,
  Outbox,
  Inbox,
  View,
  Worker,
} from "tractorbeam-effect-draft";

const Trace = Schema.Struct({
  id: Schema.String,
  status: Schema.Literals(["failed", "ok"]),
  durationMs: Schema.Finite,
  messages: Schema.String,
});

export const Telemetry = Connection.make("Telemetry", Inbox.Webhooks);
export const Deliveries = Inbox.webhook("Deliveries", Telemetry);
const decodeTrace = Schema.decodeUnknownEffect(Schema.fromJsonString(Trace));

export const DecodeTrace = Fn.make("DecodeTrace", {
  input: Inbox.Delivery,
  output: Trace,
  error: Schema.TaggedStruct("InvalidTrace", { deliveryId: Schema.String }),
  run: ({ id, body }) =>
    decodeTrace(new TextDecoder().decode(body)).pipe(
      Effect.mapError(() => ({ _tag: "InvalidTrace" as const, deliveryId: id })),
    ),
});

export const Traces = View.make("Traces", {
  query: Query.from(Deliveries)
    .where((d) => eq(d.event, "trace"))
    .extend((d) => ({ trace: DecodeTrace.call(d) }))
    .select((d) => d.trace),
});

const Analysis = Schema.Struct({ category: Schema.String, severity: Schema.Finite });

const AnalysisError = Schema.Union([
  Schema.TaggedStruct("RateLimited", {}),
  Schema.TaggedStruct("InvalidTrace", {}),
]);

export class Model extends Context.Service<
  Model,
  {
    classify: (text: string) => Effect.Effect<typeof Analysis.Type, typeof AnalysisError.Type>;
  }
>()("tractorbeam-effect-draft/examples/Analytics/Model") {}

export const AnalyzeTrace = Fn.make("AnalyzeTrace", {
  input: Schema.String,
  output: Analysis,
  error: AnalysisError,
  timeout: "30 seconds",
  retry: { maxAttempts: 3, initialDelay: "1 second", when: ["RateLimited"] },
  run: (text) => Model.use((model) => model.classify(text)),
});

export const EmbedTrace = Fn.make("EmbedTrace", {
  input: Schema.String,
  output: Schema.Array(Schema.Finite),
});

export const FailedTraces = Query.from(Traces).where((t) => eq(t.status, "failed"));

export const withAnalysis = (query: typeof FailedTraces) =>
  query.extend((t) => ({
    analysis: AnalyzeTrace.call(t.messages),
  }));

export const analysisRows = FailedTraces.pipe(withAnalysis).select((t) => ({
  traceId: t.id,
  category: t.analysis.category,
  severity: t.analysis.severity,
}));

export const Investigations = Outbox.make("Investigations", {
  query: analysisRows.materialize(),
  to: (batch) => Effect.log(batch),
});

export const Embeddings = View.make("Embeddings", {
  query: FailedTraces.where((t) => gt(t.durationMs, 1000)).select((t) => ({
    traceId: t.id,
    vector: EmbedTrace.call(t.messages),
  })),
});

export const AgentAnalytics = Pipeline.make("AgentAnalytics", {
  inboxes: [Deliveries],
  functions: [DecodeTrace, AnalyzeTrace, EmbedTrace],
  views: [Traces, Embeddings],
  outboxes: [Investigations],
});

const EmbeddingsLive = EmbedTrace.layer({
  batch: { maxSize: 128, maxWait: "100 millis" },
  run: (texts) => Effect.succeed(texts.map((text) => [text.length])),
});

export const Handlers = Layer.mergeAll(
  AnalyzeTrace.Live,
  EmbeddingsLive,
  DecodeTrace.Live,
  Investigations.Live,
);

const TelemetryTest = Layer.succeed(Telemetry, {
  deliveries: Stream.make({
    endpoint: "traces",
    offset: 1n,
    event: "trace",
    id: "delivery-1",
    body: new TextEncoder().encode(
      '{"id":"t1","status":"failed","durationMs":1500,"messages":"Request timed out"}',
    ),
  }),
});

const ModelTest = Layer.succeed(Model, {
  classify: (text) =>
    Effect.succeed(
      text.includes("timed out")
        ? { category: "timeout", severity: 3 }
        : { category: "other", severity: 1 },
    ),
});

export const AnalyticsWorker = Worker.from(AgentAnalytics);
export const LocalWorker = AnalyticsWorker.layer.pipe(
  Layer.provide(Handlers),
  Layer.provide(ModelTest),
);
export const LocalInbox = Deliveries.Live.pipe(Layer.provide(TelemetryTest));
