import { SqliteClient } from "@effect/sql-sqlite-node";
import {
  Fn,
  Inbox,
  LocalPipelineEngine,
  Outbox,
  Pipeline,
  type PipelineEngine,
  Query,
  Resource,
  View,
  Worker,
} from "@tractorbeam/pipelines";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import type * as Types from "effect/Types";

import {
  AgentAnalytics,
  EmbeddingsLive,
  Model,
} from "../../../examples/analytics/src/Analytics.ts";

// @ts-expect-error EmbedTrace is declared but has no local implementation.
LocalPipelineEngine.layerSql(AgentAnalytics);

const analytics = Pipeline.make("Local", {
  inboxes: AgentAnalytics.inboxes,
  functions: [AgentAnalytics.functions[0], AgentAnalytics.functions[1], EmbeddingsLive],
  outboxes: AgentAnalytics.outboxes,
});

const Local = LocalPipelineEngine.layerSql(analytics);

Local satisfies Layer.Layer<
  "Pipeline/Local",
  PipelineEngine.EngineError | SqlError.SqlError,
  SqlClient.SqlClient | Model
>;

// @ts-expect-error Pipelines with the same operations have distinct service keys.
Local satisfies Layer.Layer<
  "Pipeline/Other",
  PipelineEngine.EngineError | SqlError.SqlError,
  SqlClient.SqlClient | Model
>;

// @ts-expect-error Deriving the worker must preserve AnalyzeTrace's model dependency.
Local satisfies Layer.Layer<
  "Pipeline/Local",
  PipelineEngine.EngineError | SqlError.SqlError,
  SqlClient.SqlClient
>;

const GPU = Resource.make("GPU");

const render = Fn.make("Render", {
  input: Schema.Int,
  output: Schema.Int,
  resources: [GPU],
  run: (id) => Effect.as(Model, id),
});

const pipeline = Pipeline.make("Rendering", { inboxes: [], functions: [render], outboxes: [] });
const Rendering = LocalPipelineEngine.layerSql(pipeline);
const worker = Worker.make(render);
const Sql = LocalPipelineEngine.layerSql(worker);
const outbound = Worker.run(worker);

true satisfies Types.Equals<
  Layer.Services<typeof Rendering>,
  SqlClient.SqlClient | Model | "Resource/GPU"
>;

true satisfies Types.Equals<
  Layer.Services<typeof Sql>,
  SqlClient.SqlClient | Model | "Resource/GPU"
>;

true satisfies Types.Equals<Effect.Services<typeof outbound>, Worker.Client | Model>;

class Refused extends Schema.TaggedError<Refused>()("Refused", {}) {}

class Report extends Context.Service<Report, string>()(
  "@tractorbeam/pipelines/test/LocalPipelineEngine.types/Report",
) {}

const Storage = SqliteClient.layer({ filename: ":memory:" });
const ModelLive = Layer.effect(Model, Effect.never);
const Limits = GPU.layer(Resource.maxConcurrency(1));
const ReportLive = Layer.effect(Report, Effect.fail(Refused.make()));
const Providers = Layer.mergeAll(ModelLive, Limits, ReportLive);

const program = Effect.gen(function* () {
  yield* pipeline;
  yield* Report;
  return 1 as const;
});

const ran = LocalPipelineEngine.run(pipeline, { storage: Storage, providers: Providers }, program);

true satisfies Types.Equals<
  typeof ran,
  Effect.Effect<1, Refused | PipelineEngine.EngineError | SqlError.SqlError>
>;

// Each mistake is reported on the option that has to change.
LocalPipelineEngine.run(
  pipeline,
  {
    storage: Storage,
    // @ts-expect-error Render needs Model.
    providers: Layer.merge(Limits, ReportLive),
  },
  program,
);

LocalPipelineEngine.run(
  pipeline,
  {
    storage: Storage,
    // @ts-expect-error Render's resource needs its limits.
    providers: Layer.merge(ModelLive, ReportLive),
  },
  program,
);

LocalPipelineEngine.run(
  pipeline,
  {
    storage: Storage,
    // @ts-expect-error The program needs Report.
    providers: Layer.merge(ModelLive, Limits),
  },
  program,
);

LocalPipelineEngine.run(
  pipeline,
  {
    storage: Storage,
    // @ts-expect-error Storage is private to the engine, so a provider can't borrow it.
    providers: Layer.mergeAll(
      Layer.effect(Model, Effect.andThen(SqlClient.SqlClient, Effect.never)),
      Limits,
      ReportLive,
    ),
  },
  program,
);

LocalPipelineEngine.run(
  pipeline,
  {
    // @ts-expect-error Storage must supply a SqlClient.
    storage: ReportLive,
    providers: Providers,
  },
  program,
);

// @ts-expect-error EmbedTrace is declared but has no local implementation.
LocalPipelineEngine.run(AgentAnalytics, { storage: Storage, providers: ModelLive }, Effect.void);

const Numbers = Inbox.make("Numbers", { schema: Schema.Struct({ value: Schema.Int }) });
const numbers = Query.from(Numbers).select((n) => n);
// @ts-expect-error Query names belong to the runner, not the registered pipeline.
Pipeline.make("Numbers", { inboxes: [Numbers], queries: { numbers } });
const Copy = View.make("Copy", { query: numbers });
const Send = Outbox.make("Send", { query: numbers, to: () => Effect.asVoid(Model) });
const Declared = Outbox.make("Declared", { query: numbers });

const implicit = Pipeline.make("Rendering", { functions: [render] });
const Implicit = LocalPipelineEngine.layerSql(implicit);
true satisfies Types.Equals<typeof Implicit, typeof Rendering>;
true satisfies Types.Equals<typeof implicit.functions, readonly [typeof render]>;
true satisfies Types.Equals<typeof implicit.inboxes, readonly []>;
true satisfies Types.Equals<typeof implicit.views, readonly []>;
true satisfies Types.Equals<typeof implicit.outboxes, readonly []>;

const Passive = LocalPipelineEngine.layerSql(
  Pipeline.make("Passive", { inboxes: [Numbers], views: [Copy] }),
);

true satisfies Types.Equals<Layer.Services<typeof Passive>, SqlClient.SqlClient>;
const Empty = LocalPipelineEngine.layerSql(Pipeline.make("Empty", {}));
true satisfies Types.Equals<Layer.Services<typeof Empty>, SqlClient.SqlClient>;

const Sending = LocalPipelineEngine.layerSql(
  Pipeline.make("Sending", { inboxes: [Numbers], outboxes: [Send] }),
);

true satisfies Types.Equals<Layer.Services<typeof Sending>, SqlClient.SqlClient | Model>;

const declared = Pipeline.make("Declared", { inboxes: [Numbers], outboxes: [Declared] });
// @ts-expect-error Omitting functions does not hide an outbox without an implementation.
LocalPipelineEngine.layerSql(declared);
// @ts-expect-error A misspelled list must not look like an omitted one.
Pipeline.make("Misspelled", { inboxes: [Numbers], function: [render] });
// @ts-expect-error A misspelled list is rejected even when it is the only one.
Pipeline.make("Misspelled", { outbox: [Send] });
// @ts-expect-error An inbox is not a function.
Pipeline.make("Misplaced", { functions: [Numbers] });
// @ts-expect-error A function is not an outbox.
Pipeline.make("Misplaced", { outboxes: [render] });
// @ts-expect-error A pipeline still takes its members, even when there are none.
Pipeline.make("Missing");
