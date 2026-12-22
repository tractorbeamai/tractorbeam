import { Outbox, Inbox, View, type Pipeline } from "@tractorbeam/pipelines";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { analysisRows, Deliveries, Telemetry } from "../../../examples/analytics/src/Analytics.ts";

// @ts-expect-error Missing telemetry connection.
Deliveries.Live satisfies Layer.Layer<"Inbox/Deliveries">;
// @ts-expect-error Decoding belongs in a named function, outside ingress.
Inbox.webhook("Bad", Telemetry, () => Effect.succeed([]));

Inbox.make("Bad", {
  schema: Schema.Struct({ n: Schema.Finite }),
  // @ts-expect-error The transport must produce the inbox schema.
  from: Stream.make({ n: "bad" }),
});

declare const pipeline: Pipeline.Service;
const ByTrace = View.make("ByTrace", { query: analysisRows });

pipeline
  .snapshot(ByTrace)
  .pipe(Effect.map(({ rows }) => rows[0]?.traceId satisfies string | undefined));

// @ts-expect-error Only a registered view has a readable cursor.
pipeline.snapshot(analysisRows);
// @ts-expect-error A query alone does not identify a subscription.
pipeline.subscribe(analysisRows, "start");

Outbox.make("Log", {
  query: analysisRows,
  to: (batch) => Effect.log(batch.changes[0]?.row.severity),
});
