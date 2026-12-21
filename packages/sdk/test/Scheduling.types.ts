import { Fn, Worker } from "@tractorbeam/sdk";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";

import { EmbedTrace } from "../../../examples/analytics/src/Analytics.ts";
import * as Assignments from "../src/internal/assignments.ts";
import { Resources } from "../src/internal/fn.ts";
import * as Resource from "../src/internal/resource.ts";
import { Handlers } from "../src/internal/worker.ts";
import { Inference } from "./scheduling.ts";

const Count = Fn.make("Count", {
  input: Schema.Struct({ text: Schema.String, tokens: Schema.Finite }),
  output: Schema.Finite,
});

const run = () => Effect.succeed(1);
Count.toLayer({ [Resources]: [Inference], run });
// @ts-expect-error Token demand is numeric.
Count.toLayer({ [Resources]: [Inference.require({ tokens: "text" })], run });
// @ts-expect-error Missing field.
Count.toLayer({ [Resources]: [Inference.require({ tokens: "missing" })], run });
// @ts-expect-error No implicit tokens field on a string.
EmbedTrace.toLayer({ [Resources]: [Inference], run: () => Effect.succeed([1]) });

class Model extends Context.Service<Model, number>()(
  "@tractorbeam/sdk/test/Scheduling.types/Model",
) {}
const gpu = Resource.make("GPU");
const count = Count.toLayer({ [Resources]: [Inference], run: () => Model });

const render = Fn.make("Render", {
  input: Schema.String,
  output: Schema.String,
  [Resources]: [gpu],
  run: Effect.succeed,
});

const worker = Worker.from({ functions: [count, render], outboxes: [] });
const queue = Assignments.makeMemory(Worker.from(worker));
true satisfies Types.Equals<Effect.Services<typeof queue>, "Resource/Inference" | "Resource/GPU">;
true satisfies Types.Equals<Layer.Services<(typeof worker)[typeof Handlers]>, Model>;
