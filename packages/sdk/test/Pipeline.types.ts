import { Inbox, type Pipeline, type PipelineEngine, Query } from "@tractorbeam/sdk";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

declare const pipeline: Pipeline.Service;
declare const wait: boolean;
declare const options: { wait?: false };
const Documents = Inbox.make("Documents", { schema: Schema.Struct({ text: Schema.String }) });
const insert = Documents.insert([{ text: "hello" }]) satisfies Pipeline.Statement;
const query = Query.from(Documents).select((d) => ({ body: d.text })) satisfies Pipeline.Statement;
type Rows = readonly { readonly body: string }[];

pipeline.evaluate(insert, { id: "one" }) satisfies Effect.Effect<void, PipelineEngine.EngineError>;

pipeline.evaluate(query) satisfies Effect.Effect<
  Rows,
  PipelineEngine.EngineError | Schema.SchemaError
>;

pipeline.evaluate(query, { wait: true }) satisfies Effect.Effect<Rows, unknown>;

pipeline.evaluate(query, { wait }) satisfies Effect.Effect<
  Rows | Pipeline.Evaluation<Rows>,
  unknown
>;

const write = pipeline.evaluate(insert, { id: "one", wait: false });
const read = pipeline.evaluate(query, { wait: false });
const optional = pipeline.evaluate(query, options);
declare const result: Effect.Success<typeof optional>;
// @ts-expect-error Omitting wait returns rows even when false is the only explicit option.
result satisfies Pipeline.Evaluation<Rows>;
declare const accepted: Effect.Success<typeof write>;
declare const pending: Effect.Success<typeof read>;
accepted.id satisfies string;
accepted.await satisfies Effect.Effect<void, PipelineEngine.EngineError>;
pending.await satisfies Effect.Effect<Rows, PipelineEngine.EngineError | Schema.SchemaError>;

// @ts-expect-error Queries have no durable batch ID.
pending.id satisfies string;
// @ts-expect-error An insert requires a batch ID, even when waiting.
pipeline.evaluate(insert);
// @ts-expect-error Only inserts take a batch ID.
pipeline.evaluate(query, { id: "one" });
// @ts-expect-error Rows must match the inbox schema.
Documents.insert([{ text: 1 }]);
