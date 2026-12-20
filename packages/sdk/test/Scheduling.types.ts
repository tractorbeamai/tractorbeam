import { Fn } from "@tractorbeam/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EmbedTrace } from "../../../examples/analytics/Analytics.ts";
import { Resources } from "../src/internal/fn.ts";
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
