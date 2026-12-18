import { Fn } from "@tractorbeam/sdk";
import { Resource } from "@tractorbeam/sdk/scheduling";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// Every deployment slot shares this budget. A batch pays for one slot and
// the sum of its texts' estimated tokens before the worker receives it.
export const Inference = Resource.make("Inference", Schema.Struct({ tokens: Schema.Finite }));

const EmbedTrace = Fn.make("EmbedTrace", {
  input: Schema.Struct({ text: Schema.String, estimatedTokens: Schema.Finite }),
  output: Schema.Array(Schema.Finite),
});

export const EmbeddingsLive = EmbedTrace.implement({
  resources: [Inference.require({ tokens: "estimatedTokens" })],
  batch: { maxSize: 32, maxWait: "100 millis" },
  run: (rows) => Effect.succeed(rows.map(({ text }) => [text.length])),
});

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
