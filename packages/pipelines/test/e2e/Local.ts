import { LocalPipelineEngine } from "@tractorbeam/pipelines";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { Sql } from "../sqlite.ts";
import { AgentAnalytics, ModelTest, run, worker } from "./Analytics.ts";

const Live = AgentAnalytics.layer.pipe(
  Layer.provide(LocalPipelineEngine.layerSql(worker)),
  Layer.provide([ModelTest, Sql]),
);

await Effect.runPromise(run.pipe(Effect.provide(Live)));
