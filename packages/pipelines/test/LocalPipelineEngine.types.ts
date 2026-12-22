import { SqliteClient } from "@effect/sql-sqlite-node";
import {
  Fn,
  LocalPipelineEngine,
  Pipeline,
  type PipelineEngine,
  Resource,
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
LocalPipelineEngine.layerMemory(AgentAnalytics);

const analytics = Pipeline.make("Local", {
  inboxes: AgentAnalytics.inboxes,
  functions: [AgentAnalytics.functions[0], AgentAnalytics.functions[1], EmbeddingsLive],
  outboxes: AgentAnalytics.outboxes,
});

const Local = LocalPipelineEngine.layerMemory(analytics);
Local satisfies Layer.Layer<"Pipeline/Local", PipelineEngine.EngineError, Model>;
// @ts-expect-error Pipelines with the same operations have distinct service keys.
Local satisfies Layer.Layer<"Pipeline/Other", PipelineEngine.EngineError, Model>;
// @ts-expect-error Deriving the worker must preserve AnalyzeTrace's model dependency.
Local satisfies Layer.Layer<"Pipeline/Local", PipelineEngine.EngineError>;

const GPU = Resource.make("GPU");

const render = Fn.make("Render", {
  input: Schema.Int,
  output: Schema.Int,
  resources: [GPU],
  run: (id) => Effect.as(Model, id),
});

const pipeline = Pipeline.make("Rendering", { inboxes: [], functions: [render], outboxes: [] });
const Memory = LocalPipelineEngine.layerMemory(pipeline);
const worker = Worker.make(render);
const Sql = LocalPipelineEngine.layerSql(worker);
const outbound = Worker.run(worker);
true satisfies Types.Equals<Layer.Services<typeof Memory>, Model | "Resource/GPU">;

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
