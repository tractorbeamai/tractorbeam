import { Resource } from "@tractorbeam/sdk/scheduling";
import * as Schema from "effect/Schema";

import { EmbedTrace } from "./Analytics.ts";

// Every deployment slot shares this budget. A batch pays for one slot and
// the sum of its texts' estimated tokens before the worker receives it.
export const Inference = Resource.make("Inference", Schema.Struct({ tokens: Schema.Finite }));
export const embeddings = Inference.request(EmbedTrace, (text) => ({
  tokens: Math.ceil(text.length / 4),
}));

export const InferenceLive = Inference.layer(
  Resource.all(
    Resource.concurrency(8),
    Resource.tokenBucket({
      capacity: 100_000,
      refillMs: 60_000,
      cost: (demands) => demands.reduce((sum, demand) => sum + demand.tokens, 0),
    }),
  ),
);
