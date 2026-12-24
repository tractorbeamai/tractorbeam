import { LocalPipelineEngine, Pipeline, Query, Worker } from "@tractorbeam/pipelines";
import * as Engine from "@tractorbeam/pipelines/PipelineEngine";
import * as Layer from "effect/Layer";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import {
  AgentAnalytics,
  AnalyticsWorker,
  AnalyzeTrace,
  FailedTraces,
  type Model,
} from "../../../examples/analytics/src/Analytics.ts";

const worker: Worker.Worker<never, Model> = AnalyticsWorker;
const Local = LocalPipelineEngine.layerSql(worker);

AgentAnalytics.layer.pipe(Layer.provide(Local)) satisfies Layer.Layer<
  "Pipeline/AgentAnalytics",
  Engine.EngineError | SqlError.SqlError,
  SqlClient.SqlClient | Model
>;

const query = FailedTraces.select((row) => row);

type Private<A extends never> = A;
export type PrivateMembers = Private<
  | Extract<keyof typeof import("@tractorbeam/pipelines/Ai"), "GenerateObject" | "Embed">
  | Extract<keyof typeof AnalyzeTrace, "_tag" | "config" | "attempts">
  | Extract<keyof typeof query, "from" | "steps" | "select">
  | Extract<keyof typeof AgentAnalytics, "logicalPlan">
  | Extract<keyof typeof AnalyzeTrace.Live, "rpc">
  | Extract<keyof typeof AnalyticsWorker, "rpcs">
  | Extract<keyof typeof Engine, "makeUnsafe" | "PipelineEngine">
  | Extract<keyof typeof LocalPipelineEngine, "layerAssignments">
  | Extract<keyof typeof Query, "expression" | "columns" | "ExpressionTypeId">
  | Extract<keyof typeof import("@tractorbeam/pipelines"), "Scheduler" | "WorkerProtocol">
>;
// @ts-expect-error The engine's row encoding is private.
export type Encoded = Pipeline.Encoded;
// @ts-expect-error Scheduler selection stays private.
export type Scheduler = typeof import("@tractorbeam/pipelines/Scheduler");
// @ts-expect-error The package blocks direct imports of internal modules.
export type Protocol = typeof import("@tractorbeam/pipelines/internal/workerProtocol");
