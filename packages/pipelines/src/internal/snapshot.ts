import * as Schema from "effect/Schema";

import type { Change } from "./query.ts";

// The engine cannot resume from this snapshot position.
export class InvalidCursor extends Schema.TaggedError<InvalidCursor>(
  "@tractorbeam/pipelines/PipelineEngine/InvalidCursor",
)("InvalidCursor", { cause: Schema.optional(Schema.Defect()) }) {}

export type Snapshot<A> = { readonly cursor: string; readonly rows: readonly A[] };
export type Frame<A> = { readonly cursor: string; readonly changes: readonly Change<A>[] };
