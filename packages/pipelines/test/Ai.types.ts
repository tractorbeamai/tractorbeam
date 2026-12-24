import { Ai, Query, Resource } from "@tractorbeam/pipelines";
import * as Schema from "effect/Schema";

const input = Schema.Struct({ trace: Schema.Struct({ text: Schema.String }) });
const output = Schema.Struct({ detected: Schema.Boolean });

const account = Resource.make("Account", {
  demand: Schema.Struct({ tokens: Schema.Int }),
  consumption: Ai.Usage,
});

// @ts-expect-error Slot-only resources cannot store token counts.
Ai.track(Resource.make("Slots"));
// @ts-expect-error A text input cannot supply the account's token estimate.
Ai.embed("Embed", { resources: [Ai.track(account)] });

Query.from(account.consumption).aggregate((c) => ({
  input: Query.sum(c.amount.inputTokens),
  // @ts-expect-error Model IDs aren't counts.
  model: Query.sum(c.amount.model),
}));

Ai.generateObject("Mapped", {
  input: Schema.Struct({ text: Schema.String, estimate: Schema.Int }),
  output,
  resources: [Ai.track(account.require({ tokens: "estimate" }))],
  prompt: (row) => Ai.prompt`${row.text}`,
});

Ai.generateObject("Detect", {
  input,
  output,
  // @ts-expect-error Prompt fields follow the input schema.
  prompt: (row) => Ai.prompt`${row.trace.missing}`,
});

Ai.generateObject("Review", {
  input,
  output,
  // @ts-expect-error An explicit key projects top-level input fields.
  key: ["text"],
  prompt: (row) => Ai.prompt`${row.trace.text}`,
});
