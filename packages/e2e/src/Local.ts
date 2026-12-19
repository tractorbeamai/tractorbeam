import { layerMemory } from "@tractorbeam/engine";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { AgentAnalytics, ModelTest, run, worker } from "./Analytics.ts";

const Live = AgentAnalytics.layer.pipe(
  Layer.provide(layerMemory(worker)),
  Layer.provide(ModelTest),
);

await Effect.runPromise(run.pipe(Effect.provide(Live)));
