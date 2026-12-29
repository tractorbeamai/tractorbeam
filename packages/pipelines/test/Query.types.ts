import { SqliteClient } from "@effect/sql-sqlite-node";
import {
  and,
  eq,
  Fn,
  gt,
  Inbox,
  isNotNull,
  isNull,
  LocalPipelineEngine,
  or,
  Pipeline,
  WorkerHttp,
  Query,
  Outbox,
  View,
} from "@tractorbeam/pipelines";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import type * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Types from "effect/Types";

import {
  AnalyzeTrace,
  Embeddings,
  EmbedTrace,
  FailedTraces,
  Investigations,
  Model,
  Traces,
  analyzed as analyzedTraces,
} from "../../../examples/analytics/src/Analytics.ts";
import { Suspicious } from "../../../examples/trace-mining/src/TraceMining.ts";

const flagged = Query.from(Suspicious);
const collected = flagged.aggregate((r) => ({ rows: Query.arrayAgg(Query.distinct(r)) }));

Query.from(collected)
  .unnest((r) => ({ row: r.rows }))
  .select((r) => ({ id: r.row.traceId }));

// @ts-expect-error A string is not a vector.
flagged.select((r) => ({ score: Query.cosineSimilarity(r.traceId, r.traceId) }));
// @ts-expect-error Arrays of records aren't numeric vectors.
Query.from(collected).select((r) => ({ score: Query.cosineSimilarity(r.rows, r.rows) }));
// @ts-expect-error A scalar cannot produce element rows.
flagged.unnest((t) => ({ item: t.traceId }));
// @ts-expect-error Unnest cannot shadow an input column.
flagged.unnest((t) => ({ traceId: t.findings.failures }));
const findings = flagged.unnest((t) => ({ failure: t.findings.failures }));
// @ts-expect-error The element keeps its nested schema.
findings.where((t) => gt(t.failure.evidence, 0));
// @ts-expect-error A continuous top-k needs an explicit ordering.
findings.limit(10);

const input = Schema.Struct({
  text: Schema.String,
  requestId: Schema.String,
  model: Schema.String,
});

const Length = Fn.make("Length", {
  input,
  output: Schema.Finite,
  key: ["model", "text"],
  run: (value) => Effect.succeed(value.text.length),
});

Length.toLayer({
  batch: { key: ["model"], maxSize: 32, maxWait: "100 millis" },
  run: (values) => Effect.succeed(values.map((value) => Result.succeed(value.text.length))),
});

type CallStatus = typeof AnalyzeTrace.logicalCalls.schema.Type.status;
export const pending: CallStatus = { _tag: "Queued" };
export const failed: CallStatus = { _tag: "Failed", error: { _tag: "InvalidTrace" } };
// @ts-expect-error Worker defects are not declared failures.
export const defect: CallStatus = { _tag: "Failed", error: new Error() };
// @ts-expect-error Successful logical calls must carry an output.
export const missingOutput: CallStatus = { _tag: "Succeeded" };

AnalyzeTrace.toLayer({
  // @ts-expect-error Determinism requires a boolean.
  deterministic: "false",
  run: () => Effect.fail({ _tag: "RateLimited" as const }),
});

const Caller = Fn.make("Caller", {
  input: Schema.String,
  output: Schema.Finite,
  run: (text) => Length({ text, requestId: "", model: "" }),
});

const Sqlite = SqliteClient.layer({ filename: ":memory:" });
const complete = Pipeline.make("Complete", { functions: [Length, Caller] });
const incomplete = Pipeline.make("Incomplete", { functions: [Caller] });
const Http = WorkerHttp.layerProtocol({ url: "" });
type Services<L extends Layer.Any> = Layer.Services<L>;
const Local = LocalPipelineEngine.layerSql(complete);
true satisfies Types.Equals<Services<typeof Local>, SqlClient.SqlClient>;
const Unlinked = LocalPipelineEngine.layerSql(incomplete);
true satisfies Types.Equals<Services<typeof Unlinked>, SqlClient.SqlClient | "Fn/Length">;
const UnlinkedRemote = LocalPipelineEngine.layerSql(incomplete, Http);
"Fn/Length" satisfies Services<typeof UnlinkedRemote>;
const Remote = LocalPipelineEngine.layerSql(complete, Http);
// @ts-expect-error The pipeline holds every child.
"Fn/Length" satisfies Services<typeof Remote>;
LocalPipelineEngine.run(complete, { storage: Sqlite, providers: Layer.empty }, Effect.void);

LocalPipelineEngine.run(
  incomplete,
  // @ts-expect-error The pipeline doesn't include Length.
  { storage: Sqlite, providers: Layer.empty },
  Effect.void,
);

Length.toLayer({
  batch: { maxSize: 2, maxWait: 0 },
  run: (values) => Effect.map(Caller(values[0].text), (n) => values.map(() => Result.succeed(n))),
  // @ts-expect-error A batch handler cannot call other functions.
}) satisfies Layer.Layer<Rpc.Handler<"Length">, never, "Fn/Caller">;

// @ts-expect-error The declaration sets the retry policy, not the worker.
EmbedTrace.toLayer({ retry: { maxAttempts: 2 }, run: () => Effect.succeed([1]) });

// @ts-expect-error A handler cannot introduce an undeclared error.
EmbedTrace.toLayer(() => Effect.fail("timeout"));
// @ts-expect-error The key must reference an input field.
Fn.make("Typo", { input, output: Schema.Finite, key: ["typo"] });
// @ts-expect-error Fresh observations require distinct keys.
Fn.make("InvalidMemo", { input, output: Schema.Finite, memo: false });
// @ts-expect-error The inline implementation must return a number.
Fn.make("Wrong", { input, output: Schema.Finite, run: (value) => Effect.succeed(value.text) });
// @ts-expect-error An abstract function has no default implementation.
export const missingLive = EmbedTrace.Live;
// @ts-expect-error The worker must supply Model before it can run the inline implementation.
AnalyzeTrace.Live satisfies Layer.Layer<Rpc.Handler<"AnalyzeTrace">>;

AnalyzeTrace.toLayer((text) =>
  Model.use((model) => model.classify(text)),
) satisfies typeof AnalyzeTrace.Live;

AnalyzeTrace.Live satisfies Layer.Layer<Rpc.Handler<"AnalyzeTrace">, never, Model>;

Fn.make("BatchLength", {
  input: Schema.String,
  output: Schema.Finite,
  batch: { maxSize: 10, maxWait: "50 millis" },
  run: (texts) => Effect.succeed(texts.map((text) => Result.succeed(text.length))),
});

EmbedTrace.toLayer({ run: (text) => Effect.succeed([text.trim().length]) });

EmbedTrace.toLayer({
  batch: { maxSize: 10, maxWait: "1 second" },
  // @ts-expect-error A batch implementation receives a non-empty array, not one text.
  run: (text: string) => Effect.succeed([Result.succeed([text.length])]),
});

EmbedTrace.toLayer({
  batch: { maxSize: 10, maxWait: "1 second" },
  // @ts-expect-error Batching still requires one vector per input, not a scalar.
  run: (texts) => Effect.succeed(texts.map((text) => Result.succeed(text.length))),
});

const schema = Investigations.schema;
export const inferred: Schema.Schema<{ traceId: string; category: string; severity: number }> =
  schema;
export const embedding: Schema.Schema<readonly number[]> = Embeddings.schema.fields.vector;

EmbedTrace.toLayer({
  batch: { maxSize: 32, maxWait: "1 second" },
  // @ts-expect-error Each output needs an explicit Result, even for infallible functions.
  run: () => Effect.succeed([[1, 2]]),
});

// @ts-expect-error A scalar handler must return the full analysis.
AnalyzeTrace.toLayer({ run: (text) => Effect.succeed(text) });
const analyzed = Query.from(analyzedTraces);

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
}> = totals.schema;
// @ts-expect-error Subqueries expose only their output columns.
Query.from(totals).select((t) => ({ id: t.id }));
// @ts-expect-error An empty sum needs an explicit fallback before arithmetic.
Query.from(totals).select((t) => ({ duration: Query.add(t.duration, 1) }));
// @ts-expect-error DISTINCT modifies an aggregate input, not a projected value.
FailedTraces.select((t) => ({ id: Query.distinct(t.id) }));

const sized = FailedTraces.select((t) => ({
  size: Query.caseWhen(gt(t.durationMs, 1000), "slow").else("fast"),
  long: Query.caseWhen(gt(t.durationMs, 1000), t.durationMs).else(null),
}));

sized.schema satisfies Schema.Schema<{ size: "slow" | "fast"; long: number | null }>;
// @ts-expect-error A missing branch is null, which can't be added.
Query.from(sized).select((t) => ({ longer: Query.add(t.long, 1) }));
// @ts-expect-error A condition must be boolean.
FailedTraces.select((t) => ({ size: Query.caseWhen(t.durationMs, 1).else(0) }));
FailedTraces.where((t) => Query.inArray(t.id, ["a", "b"]));
// @ts-expect-error Status has a closed set of values.
Query.from(Traces).where((t) => Query.inArray(t.status, ["failed", "failure"]));
// @ts-expect-error Text is in no list of numbers.
FailedTraces.where((t) => Query.inArray(t.id, [1]));
const joined = Query.from(Traces).leftJoin(Embeddings, (t, e) => eq(t.id, e.traceId));
// @ts-expect-error A left join may have no matching trace.
joined.select(({ right }) => ({ text: AnalyzeTrace.call(right.traceId) }));
const matched = joined.where(({ right }) => isNotNull(right.traceId));
matched.select(({ right }) => ({ text: AnalyzeTrace.call(right.traceId) }));
// @ts-expect-error Only the tested column is non-null.
matched.select(({ right }) => right).schema satisfies typeof Embeddings.schema;

const aliased = joined.select(({ right }) => ({ id: right.traceId, copy: right.traceId }));
const byCopy = Query.from(aliased).where((r) => isNotNull(r.copy));
byCopy.select((r) => ({ value: AnalyzeTrace.call(r.copy) }));
// @ts-expect-error Narrowing an alias does not prove anything about another path.
byCopy.select((r) => ({ value: AnalyzeTrace.call(r.id) }));

joined.where(({ right }) => isNull(right.traceId)).select(({ right }) => ({ id: right.traceId }))
  .schema satisfies Schema.Schema<{ id: null }>;

FailedTraces.select((t) => t).schema satisfies Schema.Schema<{ status: "failed" }>;

Query.from(Investigations.deliveries).select((d) => ({ id: d.deliveryId }));
// @ts-expect-error Outboxes track deliveries rather than function calls.
Query.from(Investigations.logicalCalls);

const physicalCalls = Query.from(AnalyzeTrace.physicalCalls);

physicalCalls
  .unnest((e) => ({ member: e.members }))
  .select((e) => ({
    physicalCallId: e.physicalCallId,
    logicalCallId: e.member.logicalCallId,
    attempt: e.member.attempt,
  })).schema satisfies Schema.Schema<{
  physicalCallId: string;
  logicalCallId: string;
  attempt: number;
}>;

Query.from(Investigations.physicalCalls)
  .unnest((e) => ({ member: e.members }))
  .select((e) => ({ physicalCallId: e.physicalCallId, logicalCallId: e.member.logicalCallId }));

Query.from(AnalyzeTrace.dependencies).select((d) => ({
  parent: d.parentLogicalCallId,
  child: d.childLogicalCallId,
  physicalCallId: d.physicalCallId,
}));

const logicalCalls = Query.from(AnalyzeTrace.logicalCalls);

logicalCalls.select((i) => ({ id: i.logicalCallId })).schema satisfies Schema.Schema<{
  id: string;
}>;

// @ts-expect-error Only a successful logical call has a value.
logicalCalls.select((c) => ({ value: c.status.value }));
// @ts-expect-error Only a failed logical call has an error.
logicalCalls.select((c) => ({ error: c.status.error }));
const unknown = logicalCalls.where((c) => eq(c.status._tag, "Indeterminate"));
// @ts-expect-error An indeterminate logical call has no typed failure.
unknown.select((c) => ({ error: c.status.error }));

logicalCalls.where((c) => eq(c.status._tag, "Stopped")).select((c) => ({ reason: c.status.reason }))
  .schema satisfies Schema.Schema<{ reason: string }>;

const failures = logicalCalls.where((c) => eq(c.status._tag, "Failed"));

class BadTrace extends Schema.TaggedError<BadTrace>()("BadTrace", { detail: Schema.String }) {}
const Parse = Fn.make("Parse", { input: Schema.String, output: Schema.Int, error: BadTrace });

const rejected = Query.from(Parse.logicalCalls).where((c) => eq(c.status._tag, "Failed"));

rejected.select((c) => ({ detail: c.status.error.detail })).schema satisfies Schema.Schema<{
  detail: string;
}>;

// @ts-expect-error The declared error has no status field.
rejected.select((c) => ({ status: c.status.error.status }));

rejected
  .where((c) => eq(c.status.error.detail, "missing"))
  .select((c) => ({ error: c.status.error })).schema satisfies Schema.Schema<{
  error: BadTrace & { detail: "missing" };
}>;

failures.select((c) => ({ error: c.status.error })).schema satisfies Schema.Schema<{
  error: typeof AnalyzeTrace.error.Type;
}>;

failures.select((c) => ({ status: c.status })).schema satisfies Schema.Schema<{
  status: { _tag: "Failed"; error: typeof AnalyzeTrace.error.Type };
}>;

// @ts-expect-error The failed result has no success payload.
failures.select((c) => ({ output: c.status.value }));

logicalCalls
  .pipe((q) => q.where((c) => eq(c.status._tag, "Succeeded")))
  .select((c) => ({ category: c.status.value.category })).schema satisfies Schema.Schema<{
  category: string;
}>;

const events = Query.from(
  Inbox.make("events", {
    schema: Schema.Struct({
      event: Schema.TaggedUnion({
        Sent: { to: Schema.NullOr(Schema.String), cc: Schema.NullOr(Schema.String) },
        Received: { from: Schema.String },
      }),
      seq: Schema.Finite,
    }),
  }),
);

// @ts-expect-error Only declared tags can be compared.
events.where((e) => eq(e.event._tag, "Unknown"));

const sent = events
  .where((e) => and(gt(e.seq, 0), eq(e.event._tag, "Sent")))
  .where((e) => isNotNull(e.event.to));

sent.select((e) => ({ event: e.event })).schema satisfies Schema.Schema<{
  event: { _tag: "Sent"; to: string; cc: string | null };
}>;

// @ts-expect-error Same type, different path.
sent.select((e) => ({ analysis: AnalyzeTrace.call(e.event.cc) }));
// @ts-expect-error A sent event has no sender field.
sent.select((e) => ({ from: e.event.from }));

events
  .where((e) => or(gt(e.seq, 0), eq(e.event._tag, "Sent")))
  // @ts-expect-error A disjunction does not prove that the event was sent.
  .select((e) => ({ to: e.event.to }));

const computed = events.where((e) => eq(Query.add(e.seq, 1), 2));
// @ts-expect-error A computed expression is not a direct column path.
computed.select((e) => ({ seq: e.seq })).schema satisfies Schema.Schema<{ seq: 2 }>;
// @ts-expect-error A JavaScript predicate is not a query expression.
events.where(() => true);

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
Outbox.make("Missing", { schema, query: missing });
// @ts-expect-error Raw messages cannot leak through a prebuilt projection.
Outbox.make("Extra", { schema, query: extra });
// @ts-expect-error A number cannot supply a string column.
Outbox.make("WrongType", { schema, query: wrongType });
// @ts-expect-error Views enforce the same row contract.
View.make("WrongView", { schema, query: wrongType });
// @ts-expect-error Analysis belongs to a different branch.
FailedTraces.select((t) => ({ category: t.analysis.category }));

FailedTraces.where((t) => {
  // @ts-expect-error A nested query cannot capture columns from the outer query.
  Query.from(Embeddings).select(() => ({ id: t.id }));
  return eq(t.status, "failed");
});

Inbox.make("Notes", {
  // @ts-expect-error An optional column has no null to test for.
  schema: Schema.Struct({ id: Schema.Int, note: Schema.optionalKey(Schema.String) }),
});

// @ts-expect-error An outbox cannot feed another query.
Query.from(Investigations);
// @ts-expect-error Status has a closed set of values.
FailedTraces.where((t) => eq(t.status, "failure"));
// @ts-expect-error Only numeric expressions can be ordered with gt.
FailedTraces.where((t) => gt(t.messages, 1000));
// @ts-expect-error Predicates must produce boolean expressions.
FailedTraces.where((t) => t.messages);
// @ts-expect-error AnalyzeTrace requires text.
Query.from(Embeddings).select((t) => ({ analysis: AnalyzeTrace.call(t.vector) }));
// @ts-expect-error Writers receive the declared row, without the raw messages.
Investigations.toLayer((batch) => Effect.log(batch.changes[0]?.row.messages));

Query.from(Traces).where((t) =>
  and(eq(t.status, "failed"), gt(t.durationMs, 1000), isNotNull(t.messages)),
);

View.make("Analyses", { schema, query: Investigations.query });

Outbox.make("VectorIndex", {
  schema: Schema.Struct({ id: Schema.String, embedding: Schema.Array(Schema.Finite) }),
  query: Query.from(Embeddings).select((t) => ({ id: t.traceId, embedding: t.vector })),
});

const Readings = Query.from(
  Inbox.make("Readings", {
    schema: Schema.Struct({
      id: Schema.Int,
      at: Schema.Union([Schema.String, Schema.BigInt]),
      sensor: Schema.Struct({
        celsius: Schema.optionalKey(Schema.Finite),
        site: Schema.optional(Schema.Struct({ name: Schema.String })),
      }),
    }),
  }),
);

const celsius = Readings.select((r) => ({ celsius: r.sensor.celsius }));
celsius.schema satisfies Schema.Schema<{ celsius: number | null }>;
// @ts-expect-error A field that can be left out reads as null, which can't be compared.
Readings.where((r) => gt(r.sensor.celsius, 5));
// @ts-expect-error The site can be missing.
Readings.select((r) => ({ name: r.sensor.site.name }));

const present = Readings.where((r) =>
  and(isNotNull(r.sensor.celsius), isNotNull(r.sensor.site)),
).select((r) => ({ warmer: Query.add(r.sensor.celsius, 1), name: r.sensor.site.name }));

present.schema satisfies Schema.Schema<{ warmer: number; name: string }>;
// @ts-expect-error A bigint and a string of the same digits have no order.
Readings.orderBy((r) => [Query.desc(r.at)]);

const Widened = Schema.Struct({ id: Schema.Int, note: Schema.optionalKey(Schema.String) });
// @ts-expect-error The query must supply every column that the view declares.
View.make("Widened", { schema: Widened, query: Readings.select((r) => ({ id: r.id })) });
