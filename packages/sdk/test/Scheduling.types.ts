import { Fn, Scheduler } from "@tractorbeam/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EmbedTrace } from "../../../examples/Analytics.ts";
import { Inference } from "../../../examples/Scheduling.ts";

const Count = Fn.make("Count", {
  input: Schema.Struct({ text: Schema.String, tokens: Schema.Finite }),
  output: Schema.Finite,
});

const run = () => Effect.succeed(1);
Count.toLayer({ resources: [Inference], run });
// @ts-expect-error Token demand is numeric.
Count.toLayer({ resources: [Inference.require({ tokens: "text" })], run });
// @ts-expect-error Missing field.
Count.toLayer({ resources: [Inference.require({ tokens: "missing" })], run });
// @ts-expect-error No implicit tokens field on a string.
EmbedTrace.toLayer({ resources: [Inference], run: () => Effect.succeed([1]) });

const embed: Fn.Handler<string, readonly number[], never> = {
  run: (text: string) => Effect.succeed([text.length]),
};

Scheduler.execute(embed, ["text"]) satisfies Effect.Effect<Array<readonly number[]>>;
// @ts-expect-error A logical call must match the function input.
Scheduler.execute(embed, [42]);
