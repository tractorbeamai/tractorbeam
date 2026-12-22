import { Ai } from "@tractorbeam/pipelines";
import * as Schema from "effect/Schema";

const input = Schema.Struct({ trace: Schema.Struct({ text: Schema.String }) });
const output = Schema.Struct({ detected: Schema.Boolean });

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
