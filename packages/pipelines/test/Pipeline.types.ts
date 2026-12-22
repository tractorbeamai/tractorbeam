import { Inbox, type Pipeline, type PipelineEngine, Query } from "@tractorbeam/pipelines";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

declare const pipeline: Pipeline.Service;
declare const wait: boolean;
declare const options: { wait?: false };

const Documents = Inbox.make("Documents", { initial: [{ text: "example" }] });

const Scores = Inbox.make("Scores", {
  initial: [
    { score: null, live: true },
    { score: 3, live: true },
  ],
  key: (row) => {
    // @ts-expect-error Inferred scores can be null.
    row.score satisfies number;
    return row.score?.toFixed() ?? "missing";
  },
});

Scores.insert([
  { score: 5, live: false },
  { score: null, live: true },
]);

// @ts-expect-error Scores are nullable numbers.
Scores.insert([{ score: "5", live: true }]);
// @ts-expect-error No columns to infer.
Inbox.make("Empty", { initial: [] });
// @ts-expect-error Every row needs the same columns.
Inbox.make("Missing", { initial: [{ id: 1 }, { id: 2, text: "extra" }] });

Inbox.make("Bad", {
  schema: Schema.Struct({ count: Schema.FiniteFromString }),
  // @ts-expect-error Initial rows use the decoded type.
  initial: [{ count: "1" }],
});

Inbox.make("Counts", {
  schema: Schema.Struct({ count: Schema.FiniteFromString }),
  key: (row) => {
    // @ts-expect-error Key functions receive the decoded count, not its source string.
    row.count satisfies string;
    return row.count.toFixed();
  },
});

// @ts-expect-error A record key must be a string.
Inbox.make("InvalidKey", { initial: [{ id: 1 }], key: (row) => row.id });

const insert = Documents.insert([{ text: "hello" }]) satisfies Pipeline.Statement;
const query = Query.from(Documents).select((d) => ({ body: d.text })) satisfies Pipeline.Statement;
type Rows = readonly { readonly body: string }[];

pipeline.evaluate(insert) satisfies Effect.Effect<void, PipelineEngine.EngineError>;

pipeline.evaluate(query) satisfies Effect.Effect<
  Rows,
  PipelineEngine.EngineError | Schema.SchemaError
>;

pipeline.evaluate(query, { wait: true }) satisfies Effect.Effect<Rows, unknown>;

pipeline.evaluate(query, { wait }) satisfies Effect.Effect<
  Rows | Pipeline.Evaluation<Rows>,
  unknown
>;

const write = pipeline.evaluate(insert, { wait: false });
const read = pipeline.evaluate(query, { wait: false });
const optional = pipeline.evaluate(query, options);
declare const result: Effect.Success<typeof optional>;
// @ts-expect-error Omitting wait returns rows even when false is the only explicit option.
result satisfies Pipeline.Evaluation<Rows>;
declare const accepted: Effect.Success<typeof write>;
declare const pending: Effect.Success<typeof read>;
accepted.id satisfies string;
accepted satisfies Effect.Effect<void, PipelineEngine.EngineError>;
pending satisfies Effect.Effect<Rows, PipelineEngine.EngineError | Schema.SchemaError>;

// @ts-expect-error Queries have no commit ID.
pending.id satisfies string;
// @ts-expect-error Inserts do not take caller-supplied IDs.
pipeline.evaluate(insert, { id: "one" });
// @ts-expect-error Nonblocking inserts also reject IDs.
pipeline.evaluate(insert, { id: "one", wait: false });
// @ts-expect-error Queries do not take IDs.
pipeline.evaluate(query, { id: "one" });
// @ts-expect-error Rows must match the inbox schema.
Documents.insert([{ text: 1 }]);
