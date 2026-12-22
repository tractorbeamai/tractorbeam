import {
  Fn,
  LocalPipelineEngine,
  Pipeline,
  type PipelineEngine,
  Resource,
  Worker,
} from "@tractorbeam/sdk";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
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
