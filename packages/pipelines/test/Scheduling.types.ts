import { Fn, Query, Resource, Worker } from "@tractorbeam/pipelines";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";

import { EmbedTrace } from "../../../examples/analytics/src/Analytics.ts";
import { layerAssignments } from "../src/internal/local/engine.ts";
import type { Storage } from "../src/internal/storage/storage.ts";
import { Handlers } from "../src/internal/worker/worker.ts";
import { Inference } from "./scheduling.ts";

const Count = Fn.make("Count", {
  input: Schema.Struct({ text: Schema.String, tokens: Schema.Finite }),
  output: Schema.Finite,
});

const run = () => Effect.succeed(1);
Count.toLayer({ resources: [Inference], run });
// @ts-expect-error Token request is numeric.
Count.toLayer({ resources: (row) => [Inference.request({ tokens: row.text })], run });
// @ts-expect-error Missing field.
Count.toLayer({ resources: (row) => [Inference.request({ tokens: row.missing })], run });
// @ts-expect-error A request must supply the token count.
Inference.request({});
// @ts-expect-error No implicit tokens field on a string.
EmbedTrace.toLayer({ resources: [Inference], run: () => Effect.succeed([1]) });

class Model extends Context.Service<Model, number>()(
  "@tractorbeam/pipelines/test/Scheduling.types/Model",
) {}
const gpu = Resource.make("GPU");

const count = Count.toLayer({
  resources: (row) => [gpu, Inference.request({ tokens: Query.add(row.tokens, 1) })],
  run: () => Model,
});

const limits = Resource.all<typeof Inference.requestSchema.fields>(
  Resource.maxConcurrency(8),
  Resource.tokenBucket({ limit: 10, window: "1 second", tokens: (d) => d.tokens }),
);

Inference.layer(limits);
// @ts-expect-error Missing tokens.
gpu.layer(limits);
// @ts-expect-error Unknown request property.
Inference.layer(Resource.fairShare((d) => d.organizationId));

Inference.layer(
  Resource.policy((sources) => {
    true satisfies Types.Equals<
      keyof typeof sources,
      "batch" | "queued" | "running" | "physicalCalls" | "clock"
    >;

    true satisfies Types.Equals<
      keyof typeof sources.running.schema.fields,
      "sequence" | "physicalCallId" | "startedAt" | "members"
    >;

    return Query.from(sources.running).select((call) => ({ score: call.startedAt }));
  }),
);

Inference.layer(
  // @ts-expect-error A score must be numeric.
  Resource.policy(({ clock }) => Query.from(clock).select((t) => ({ score: Query.gt(t.now, 0) }))),
);

Inference.layer(
  Resource.policy(({ clock }) =>
    // @ts-expect-error Reject misspelled columns even alongside a valid one.
    Query.from(clock).select((t) => ({ score: t.now, fit: Query.gt(t.now, 0) })),
  ),
);

const render = Fn.make("Render", {
  input: Schema.String,
  output: Schema.String,
  resources: [gpu],
  run: Effect.succeed,
});

const worker = Worker.from({ functions: [count, render], outboxes: [] });
const Queue = layerAssignments(worker);

true satisfies Types.Equals<
  Layer.Services<typeof Queue>,
  Storage | "Resource/Inference" | "Resource/GPU"
>;

true satisfies Types.Equals<Layer.Services<(typeof worker)[typeof Handlers]>, Model>;
