import { Scheduler } from "@tractorbeam/sdk/scheduling";
import * as Effect from "effect/Effect";
// @ts-expect-error Scheduling is opt-in through the scheduling subpath.
export type UnexpectedScheduler = typeof import("@tractorbeam/sdk").Scheduler;

import { Fn } from "@tractorbeam/sdk";
import * as Schema from "effect/Schema";

import { EmbedTrace } from "../../../examples/Analytics.ts";
import { Inference } from "../../../examples/Scheduling.ts";

const Count = Fn.make("Count", {
  input: Schema.Struct({ text: Schema.String, tokens: Schema.Finite }),
  output: Schema.Finite,
});

const run = () => Effect.succeed(1);
Count.implement({ resources: [Inference], run });
// @ts-expect-error Token demand is numeric.
Count.implement({ resources: [Inference.require({ tokens: "text" })], run });
// @ts-expect-error Missing field.
Count.implement({ resources: [Inference.require({ tokens: "missing" })], run });
// @ts-expect-error No implicit tokens field on a string.
EmbedTrace.implement({ resources: [Inference], run: () => Effect.succeed([1]) });

Effect.gen(function* () {
  const embed = yield* EmbedTrace;
  Scheduler.execute(embed, ["text"]) satisfies Effect.Effect<Array<readonly number[]>>;
  // @ts-expect-error A logical call must match the function input.
  Scheduler.execute(embed, [42]);
});
