import { expect, it } from "@effect/vitest";
import * as Columnar from "@tractorbeam/engine/Columnar";
import { eq, Fn, isFailure, isSome, Pipeline, Query } from "@tractorbeam/sdk";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  ExtractionCoverage,
  FailedExtractions,
  TraceMining,
} from "../../../examples/TraceMining.ts";

class BadTrace extends Schema.TaggedError<BadTrace>()("BadTrace", { detail: Schema.String }) {}

const Parse = Fn.make("Parse", {
  input: Schema.String,
  output: Schema.NullOr(Schema.FiniteFromString),
  error: BadTrace,
});

it("plans both declared and implemented functions without a worker", () => {
  const pipeline = Pipeline.make("ParseTraces", {
    inboxes: [],
    functions: [Parse.toLayer(() => Effect.succeed(42))],
    outboxes: [],
  });

  const catalog = Columnar.catalog(pipeline.plan);
  expect(catalog.functions.get(Parse.id)?.column).toEqual({ kind: "Float64", nullable: true });

  expect(catalog.relations.get(Parse.logicalCalls.id)?.column).toMatchObject({
    fields: {
      outcome: {
        kind: "Tagged",
        cases: {
          None: {},
          Some: {
            value: {
              cases: {
                Success: { success: { kind: "Float64", nullable: true } },
                Failure: { failure: { fields: { detail: { kind: "Utf8" } } } },
              },
            },
          },
        },
      },
    },
  });

  const traces = Columnar.catalog(TraceMining.plan);

  expect(traces.functions.get("Thrashing")?.column).toMatchObject({
    fields: { detected: { kind: "Boolean" } },
  });

  expect(traces.relations.get("Traces")?.column).toMatchObject({
    fields: { messages: { kind: "List" } },
  });

  expect(traces.outboxes.get("Search")?.column).toMatchObject({
    fields: { embedding: { kind: "List", item: { kind: "Float64" } } },
  });

  expect(Columnar.compile(ExtractionCoverage[Query.Plan]).column).toMatchObject({
    fields: { status: { nullable: true } },
  });

  expect(Columnar.compile(FailedExtractions[Query.Plan]).column).toMatchObject({
    fields: { error: { kind: "Utf8" } },
  });
});

it.effect.prop(
  "nested schemas preserve structural paths, nullability and native values",
  {
    wrappers: Arbitrary.array(
      Arbitrary.schema(Schema.Literals(["list", "nullable", "option", "result", "struct"])),
      { maxLength: 9 },
    ),
    number: Arbitrary.schema(Schema.Int),
  },
  ({ wrappers, number }) =>
    Effect.gen(function* () {
      let schema: Schema.Top = Schema.FiniteFromString;
      let column: Columnar.Column = { kind: "Float64", nullable: false };
      let native: unknown = number;
      let structural: unknown = number;

      for (const wrapper of wrappers) {
        switch (wrapper) {
          case "list":
            schema = Schema.Array(schema);
            column = { kind: "List", item: column, nullable: false };
            native = [native];
            structural = [structural];
            break;
          case "nullable":
            schema = Schema.NullOr(schema);
            column = { ...column, nullable: true };
            break;
          case "option":
            schema = Schema.Option(schema);

            column = {
              kind: "Tagged",
              nullable: false,
              cases: { None: {}, Some: { value: column } },
            };

            native = Option.some(native);
            structural = { _tag: "Some", value: structural };
            break;
          case "result":
            schema = Schema.Result(Schema.Boolean, schema);

            column = {
              kind: "Tagged",
              nullable: false,
              cases: {
                Success: { success: { kind: "Boolean", nullable: false } },
                Failure: { failure: column },
              },
            };

            native = Result.fail(native);
            structural = { _tag: "Failure", failure: structural };
            break;
          case "struct":
            schema = Schema.Struct({ nested: schema });
            column = { kind: "Struct", nullable: false, fields: { nested: column } };
            native = { nested: native };
            structural = { nested: structural };
            break;
        }
      }

      const compiled = Columnar.compile(schema);
      expect(compiled.column).toEqual(column);
      const encoded = yield* Schema.encodeEffect(compiled.codec)(native);
      expect(encoded).toEqual(structural);
      const decoded = yield* Schema.decodeEffect(compiled.codec)(structural);
      expect(decoded).toEqual(native);
    }),
);

it.effect.prop(
  "keeps an unmatched join, pending outcome and successful null distinct",
  { number: Arbitrary.schema(Schema.Int) },
  ({ number }) =>
    Effect.gen(function* () {
      const { codec, column } = Parse.outcome.pipe(Schema.NullOr, Columnar.compile);
      expect(column).toMatchObject({ kind: "Tagged", nullable: true });

      const values = [
        null,
        Option.none(),
        Option.some(Result.succeed(null)),
        Option.some(Result.succeed(number)),
      ];

      const rows = yield* Schema.encodeEffect(Schema.Array(codec))(values);

      expect(rows).toEqual([
        null,
        { _tag: "None" },
        { _tag: "Some", value: { _tag: "Success", success: null } },
        { _tag: "Some", value: { _tag: "Success", success: number } },
      ]);

      const decoded = yield* Schema.decodeEffect(Schema.Array(codec))(rows);
      expect(decoded).toEqual(values);
    }),
);

it.effect.prop(
  "decodes narrowed errors as native instances and checks the selected case",
  {
    detail: Arbitrary.schema(Schema.String),
    depth: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))),
  },
  ({ detail, depth }) =>
    Effect.gen(function* () {
      let terminal = Query.from(Parse.logicalCalls)
        .where((c) => isSome(c.outcome))
        .where((c) => isFailure(c.outcome.value))
        .select((c) => ({ outcome: c.outcome }));

      for (let i = 0; i < depth; i++) {
        terminal = Query.from(terminal).select((c) => c);
      }

      const query = Query.from(terminal)
        .where((c) => eq(c.outcome.value.failure.detail, detail))
        .select((c) => ({ error: c.outcome.value.failure, outcome: c.outcome }));

      const decode = Schema.decodeUnknownEffect(Columnar.compile(query[Query.Plan]).codec);
      const error = { _tag: "BadTrace", detail };
      const outcome = { _tag: "Some", value: { _tag: "Failure", failure: error } };
      const row = yield* decode({ error, outcome });
      expect(row.error).toBeInstanceOf(BadTrace);
      expect(row.outcome.value.failure).toBeInstanceOf(BadTrace);
      yield* Effect.flip(decode({ error, outcome: { _tag: "None" } }));
      const other = { ...error, detail: `${detail}!` };
      yield* Effect.flip(decode({ error: other, outcome }));

      yield* Effect.flip(
        decode({ error, outcome: { _tag: "Some", value: { _tag: "Failure", failure: other } } }),
      );
    }),
);

it.prop(
  "rejects ambiguous tags and missing fields rather than folding them into null",
  { tag: Arbitrary.schema(Schema.String), key: Arbitrary.schema(Schema.String) },
  ({ tag, key }) => {
    const unique = Schema.Union([
      Schema.TaggedStruct(tag, { n: Schema.Int }),
      Schema.TaggedStruct(`${tag}!`, {}),
    ]);

    expect(Columnar.compile(unique).column).toEqual({
      kind: "Tagged",
      nullable: false,
      cases: { [tag]: { n: { kind: "Int64", nullable: false } }, [`${tag}!`]: {} },
    });

    const ambiguous = Schema.Union([
      Schema.TaggedStruct(tag, { n: Schema.Int }),
      Schema.TaggedStruct(tag, {}),
    ]);

    expect(() => Columnar.compile(ambiguous)).toThrow(`ambiguous tag ${tag}`);

    expect(() =>
      Columnar.compile(Schema.Struct({ [key]: Schema.optionalKey(Schema.String) })),
    ).toThrow(`row.${key}`);
  },
);
