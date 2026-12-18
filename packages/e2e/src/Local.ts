import { layerMemory } from "@tractorbeam/engine";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { Analytics, run } from "./Analytics.ts";
import { ModelLive } from "./Handlers.ts";

const Live = layerMemory(Analytics).pipe(Layer.provide(ModelLive));
await Effect.runPromise(run.pipe(Effect.provide(Live)));
