import * as Context from "effect/Context";
import * as Schema from "effect/Schema";

import { count, from, type Query, sum } from "../query/query.ts";
import { physicalCallId } from "./attempt.ts";

const tokens = Schema.NullOr(Schema.Int);
export const Usage = Schema.Struct({
  model: Schema.NullOr(Schema.String),
  inputTokens: tokens,
  uncachedInputTokens: tokens,
  cacheReadTokens: tokens,
  cacheWriteTokens: tokens,
  outputTokens: tokens,
  textTokens: tokens,
  reasoningTokens: tokens,
});

// Each built-in AI handler makes one model call. The worker returns the observation
// with its reply, including when decoding the answer failed.
export const RecordUsage = Context.Reference<(usage: typeof Usage.Type) => void>(
  "@tractorbeam/pipelines/RecordUsage",
  { defaultValue: () => () => {} },
);

export const Observation = Schema.Struct({ physicalCallId, ...Usage.fields });
export const Stored = Schema.Struct({ functionId: Schema.String, ...Observation.fields });

export function totals(rows: Query<typeof Observation.fields>) {
  return from(rows).aggregate((row) => ({
    reports: count(),
    inputReports: count(row.inputTokens),
    inputTokens: sum(row.inputTokens),
    outputReports: count(row.outputTokens),
    outputTokens: sum(row.outputTokens),
    cacheReadTokens: sum(row.cacheReadTokens),
    cacheWriteTokens: sum(row.cacheWriteTokens),
  }));
}
