import * as Schema from "effect/Schema";
import { Resource } from "tractorbeam-effect-draft/scheduling";

import { EmbedTrace } from "./Analytics.ts";

// Execution-graph sketch only. The local FIFO runner has no reservation store.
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
