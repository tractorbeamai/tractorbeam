import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Outbox, Inbox, View } from "tractorbeam-effect-draft";

import { analysisRows, Deliveries, Telemetry } from "../examples/Analytics.ts";

// @ts-expect-error Missing telemetry connection.
Deliveries.Live satisfies Layer.Layer<"Inbox/Deliveries">;
// @ts-expect-error Decoding belongs in a named function, outside ingress.
Inbox.webhook("Bad", Telemetry, () => Effect.succeed([]));

Inbox.make("Bad", {
  schema: Schema.Struct({ n: Schema.Finite }),
  // @ts-expect-error The transport must produce the inbox schema.
  from: Stream.make([[{ n: "bad" }, 1n]] as const),
});

// @ts-expect-error Every outbox chooses how to consume the relation.
Outbox.make("Implicit", { query: analysisRows });
// @ts-expect-error Terminals are mutually exclusive.
analysisRows.materialize().stream();
View.make("ByTrace", { query: analysisRows.materialize() });

Outbox.make("Log", {
  query: analysisRows.stream(),
  to: (batch) => Effect.log(batch.changes[0]?.[0].severity),
});
