import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type * as Result from "effect/Result";
import * as RpcTest from "effect/rpc/RpcTest";
import { Worker } from "tractorbeam-effect-draft";

import { AnalyticsWorker, Deliveries, EmbedTrace } from "../examples/Analytics.ts";

const embeddings = Worker.make(EmbedTrace);
// @ts-expect-error A worker only hosts functions and outboxes.
Worker.make(Deliveries);
// @ts-expect-error A subset cannot implement the full pipeline protocol.
embeddings.layer satisfies typeof AnalyticsWorker.layer;
// @ts-expect-error A declaration alone cannot run without an implementation.
embeddings.layer satisfies Layer.Layer<never>;

Effect.gen(function* () {
  const client = yield* RpcTest.makeClient(embeddings.rpcs);

  const attempt = {
    physicalCallId: SecureRandom.uuidV4Unsafe(),
    logicalCallIds: [SecureRandom.uuidV4Unsafe()],
    attempt: 1,
  } as const;

  const output = yield* client.EmbedTrace({ ...attempt, inputs: ["text"] });
  output satisfies Result.Result<readonly (readonly number[])[], never>;
  // @ts-expect-error A worker only exposes its declared subset.
  client.AnalyzeTrace({ ...attempt, inputs: ["text"] });
  // @ts-expect-error Inputs retain the function's domain schema.
  client.EmbedTrace({ ...attempt, inputs: [42] });
  // @ts-expect-error A physical invocation cannot be empty.
  client.EmbedTrace({ ...attempt, inputs: [] });
});
