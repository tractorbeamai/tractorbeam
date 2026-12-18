import * as Effect from "effect/Effect";
import { Scheduler } from "tractorbeam-effect-draft/scheduling";
// @ts-expect-error Scheduling is opt-in through the scheduling subpath.
export type UnexpectedScheduler = typeof import("tractorbeam-effect-draft").Scheduler;

import { EmbedTrace } from "../examples/Analytics.ts";
import { Inference } from "../examples/Scheduling.ts";

// @ts-expect-error Token demand is numeric.
Inference.request(EmbedTrace, (text) => ({ tokens: text }));
// @ts-expect-error The projection takes the function input, not the embedding.
Inference.request(EmbedTrace, (vector: readonly number[]) => ({ tokens: vector.length }));

Effect.gen(function* () {
  const embed = yield* EmbedTrace;
  Scheduler.execute(embed, ["text"]) satisfies Effect.Effect<Array<readonly number[]>>;
  // @ts-expect-error A logical call must match the function input.
  Scheduler.execute(embed, [42]);
});
