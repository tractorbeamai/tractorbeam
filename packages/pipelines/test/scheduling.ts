import { Fn, Resource } from "@tractorbeam/pipelines";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const Inference = Resource.make("Inference", {
  request: Schema.Struct({ tokens: Schema.Finite }),
});

const EmbedTrace = Fn.make("EmbedTrace", {
  input: Schema.Struct({ text: Schema.String, estimatedTokens: Schema.Finite }),
  output: Schema.Array(Schema.Finite),
});

export const EmbeddingsLive = EmbedTrace.toLayer({
  resources: (row) => [Inference.request({ tokens: row.estimatedTokens })],
  batch: { maxSize: 32, maxWait: "100 millis" },
  run: (rows) => Effect.succeed(rows.map(({ text }) => Result.succeed([text.length]))),
});

export const InferenceLive = Inference.layer(
  Resource.maxConcurrency(8),
  Resource.tokenBucket({ limit: 100_000, window: "1 minute", tokens: (d) => d.tokens }),
);

export const FairShare = Resource.make("FairShare", {
  request: Schema.Struct({ organizationId: Schema.String }),
});
export const FairShareLive = FairShare.layer(Resource.fairShare((d) => d.organizationId));

export const DocumentLock = Resource.make("DocumentLock", {
  request: Schema.Struct({ documentId: Schema.String }),
});
export const DocumentLockLive = DocumentLock.layer(Resource.exclusive((d) => d.documentId));

export const PromptCache = Resource.make("PromptCache", {
  request: Schema.Struct({ prefix: Schema.String }),
});
export const PromptCacheLive = PromptCache.layer(
  Resource.prefixAffinity((d) => d.prefix, "1 minute"),
);
