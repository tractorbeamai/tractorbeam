import { LocalPipelineEngine } from "@tractorbeam/engine-local";
import { Pipeline, type PipelineEngine } from "@tractorbeam/sdk";
import type * as Layer from "effect/Layer";

import {
  AgentAnalytics,
  EmbeddingsLive,
  type Model,
} from "../../../examples/analytics/Analytics.ts";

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
