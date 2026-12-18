import { and, eq, Fn, gt, isNotNull, Pipeline, Query, Outbox, View } from "@tractorbeam/sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  AnalyzeTrace,
  Embeddings,
  EmbedTrace,
  FailedTraces,
  Investigations,
  Model,
  Traces,
  withAnalysis,
} from "../../../examples/Analytics.ts";

const input = Schema.Struct({
  text: Schema.String,
  requestId: Schema.String,
  model: Schema.String,
});

const Length = Fn.make("Length", {
  input,
  output: Schema.Finite,
  key: ["model", "text"],
  memo: false,
  run: (value) => Effect.succeed(value.text.length),
});

Length.implement({
  batch: { key: ["model"], maxSize: 32, maxWait: "100 millis" },
  run: (values) => Effect.succeed(values.map((value) => value.text.length)),
});

export const pending: typeof AnalyzeTrace.outcome.Type = Option.none();
export const failed: typeof AnalyzeTrace.outcome.Type = Option.some(
  Result.fail({ _tag: "InvalidTrace" as const }),
);
// @ts-expect-error Worker defects are not declared failures.
export const defect: typeof AnalyzeTrace.outcome.Type = Option.some(Result.fail(new Error()));

AnalyzeTrace.implement({
  // @ts-expect-error Only durable or recomputable execution is supported.
  execution: "ephemeral",
  run: () => Effect.fail({ _tag: "RateLimited" as const }),
});

// @ts-expect-error A handler cannot introduce an undeclared error.
EmbedTrace.implement(() => Effect.fail("timeout"));
// @ts-expect-error The key must reference an input field.
Fn.make("Typo", { input, output: Schema.Finite, key: ["typo"] });
// @ts-expect-error Only key accepts a projection.
Fn.make("InvalidMemo", { input, output: Schema.Finite, memo: () => "shared" });
// @ts-expect-error The inline implementation must return a number.
Fn.make("Wrong", { input, output: Schema.Finite, run: (value) => Effect.succeed(value.text) });
// @ts-expect-error An abstract function has no default implementation.
export const missingLive = EmbedTrace.Live;
// @ts-expect-error The worker must supply Model before it can run the inline implementation.
AnalyzeTrace.Live satisfies Layer.Layer<"Function/AnalyzeTrace">;

AnalyzeTrace.implement((text) => Model.use((model) => model.classify(text)))
  .Live satisfies Layer.Layer<"Function/AnalyzeTrace", never, Model>;

Layer.succeed(EmbedTrace, { run: (text) => Effect.succeed([text.length]) });

Fn.make("BatchLength", {
  input: Schema.String,
  output: Schema.Finite,
  batch: { maxSize: 10, maxWait: "50 millis" },
  run: (texts) => Effect.succeed(texts.map((text) => text.length)),
});

EmbedTrace.implement({ run: (text) => Effect.succeed([text.trim().length]) });

// @ts-expect-error A batch implementation receives a non-empty array, not one text.
EmbedTrace.implement({
  batch: { maxSize: 10, maxWait: "1 second" },
  run: (text: string) => Effect.succeed([text.length]),
});

EmbedTrace.implement({
  batch: { maxSize: 10, maxWait: "1 second" },
  // @ts-expect-error Batching still requires one vector per input, not a scalar.
  run: (texts) => Effect.succeed(texts.map((text) => text.length)),
});

const schema = Investigations.schema;
export const inferred: Schema.Schema<{ traceId: string; category: string; severity: number }> =
  schema;
export const embedding: Schema.Schema<readonly number[]> = Embeddings.schema.fields.vector;
// @ts-expect-error A batch of texts needs a vector per text.
EmbedTrace.of({ batch: { maxSize: 32, maxWait: "1 second" }, run: () => Effect.succeed([1, 2]) });
// @ts-expect-error A scalar handler must return the full analysis.
AnalyzeTrace.of({ run: (text) => Effect.succeed(text) });
EmbedTrace.of({ run: (text) => Effect.succeed([text.length]) });
const analyzed = FailedTraces.pipe(withAnalysis);

const totals = FailedTraces.groupBy((t) => ({ status: t.status })).aggregate((t) => ({
  requests: Query.count(),
  duration: Query.sum(t.durationMs),
  longest: Query.max(t.durationMs),
}));

export const totalSchema: Schema.Schema<{
  status: string;
  requests: number;
  duration: number | null;
  longest: number | null;
}> = totals[Query.Plan];
// @ts-expect-error Subqueries expose only their output columns.
Query.from(totals).select((t) => ({ id: t.id }));
// @ts-expect-error An empty sum needs an explicit fallback before arithmetic.
Query.from(totals).select((t) => ({ duration: Query.add(t.duration, 1) }));
// @ts-expect-error DISTINCT modifies an aggregate input, not a projected value.
FailedTraces.select((t) => ({ id: Query.distinct(t.id) }));
const joined = Query.from(Traces).leftJoin(Embeddings, (t, e) => eq(t.id, e.traceId));
// @ts-expect-error A left join may have no matching trace.
joined.select(({ right }) => ({ text: AnalyzeTrace.call(right.traceId) }));
// @ts-expect-error An aggregate cannot overwrite a partition key.
FailedTraces.groupBy((t) => ({ status: t.status })).aggregate(() => ({ status: Query.count() }));
// @ts-expect-error Raw fields must be grouped or reduced.
FailedTraces.aggregate((t) => ({ id: t.id }));
// @ts-expect-error Text cannot be summed.
FailedTraces.aggregate((t) => ({ total: Query.sum(t.messages) }));
const missing = analyzed.select((t) => ({ traceId: t.id, severity: t.analysis.severity }));
const extra = analyzed.select((t) => ({ traceId: t.id, ...t.analysis, messages: t.messages }));

const wrongType = analyzed.select((t) => ({
  traceId: t.id,
  ...t.analysis,
  category: t.durationMs,
}));

// @ts-expect-error The schema requires a category.
Outbox.make("Missing", { schema, query: missing.stream() });
// @ts-expect-error Raw messages cannot leak through a prebuilt projection.
Outbox.make("Extra", { schema, query: extra.stream() });
// @ts-expect-error A number cannot supply a string column.
Outbox.make("WrongType", { schema, query: wrongType.stream() });
// @ts-expect-error Views enforce the same row contract.
View.make("WrongView", { schema, query: wrongType });
// @ts-expect-error Analysis belongs to a different branch.
FailedTraces.select((t) => ({ category: t.analysis.category }));

FailedTraces.where((t) => {
  // @ts-expect-error A nested query cannot capture columns from another relation.
  Query.from(Embeddings).select(() => ({ id: t.id }));
  return eq(t.status, "failed");
});

// @ts-expect-error An outbox cannot feed another query.
Query.from(Investigations);
// @ts-expect-error Status has a closed set of values.
FailedTraces.where((t) => eq(t.status, "failure"));
// @ts-expect-error Only numeric expressions can be ordered with gt.
FailedTraces.where((t) => gt(t.messages, 1000));
// @ts-expect-error Predicates must produce boolean expressions.
FailedTraces.where((t) => t.messages);
// @ts-expect-error Extensions cannot overwrite existing columns.
FailedTraces.extend((t) => ({ id: t.messages }));
// @ts-expect-error AnalyzeTrace requires text.
Query.from(Embeddings).select((t) => ({ analysis: AnalyzeTrace.call(t.vector) }));
// @ts-expect-error Writers receive the declared row, without the raw messages.
Investigations.of((batch) => Effect.log(batch.changes[0]?.row.messages));

Query.from(Traces).where((t) =>
  and(eq(t.status, "failed"), gt(t.durationMs, 1000), isNotNull(t.messages)),
);

View.make("Analyses", { schema, query: Investigations.query });

Pipeline.make("Direct", {
  inboxes: [],
  views: [Traces],
  functions: [AnalyzeTrace],
  outboxes: [Investigations],
});

Outbox.make("VectorIndex", {
  schema: Schema.Struct({ id: Schema.String, embedding: Schema.Array(Schema.Finite) }),
  query: Query.from(Embeddings)
    .select((t) => ({ id: t.traceId, embedding: t.vector }))
    .stream(),
});
