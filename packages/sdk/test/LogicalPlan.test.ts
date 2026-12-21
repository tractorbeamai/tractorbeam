import { expect, it } from "@effect/vitest";
import { eq, Fn, isFailure, isSome, Query } from "@tractorbeam/sdk";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { Operation } from "../src/internal/fn.ts";
import { plan } from "../src/internal/pipeline.ts";

class BadTrace extends Schema.TaggedError<BadTrace>()("BadTrace", { detail: Schema.String }) {}

const Parse = Fn.make("Parse", {
  input: Schema.String,
  output: Schema.NullOr(Schema.FiniteFromString),
  error: BadTrace,
});

it("exposes the same logical contract with or without an implementation", () => {
  for (const member of [Parse, Parse.toLayer(() => Effect.succeed(42))]) {
    const pipeline = plan("ParseTraces", {
      inboxes: [],
      functions: [member],
      outboxes: [],
    });

    expect(pipeline.functions).toStrictEqual([
      {
        id: Parse.id,
        [Operation]: undefined,
        input: Parse.input,
        output: Parse.output,
        error: BadTrace,
        key: Parse.key,
        logicalCalls: Parse.logicalCalls,
        physicalCalls: Parse.physicalCalls,
        dependencies: Parse.dependencies,
        attempts: Parse.attempts,
      },
    ]);
  }
});

it.effect.prop(
  "planned outputs preserve nested structural paths and native values",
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
      let native: unknown = number;
      let structural: unknown = number;

      for (const wrapper of wrappers) {
        switch (wrapper) {
          case "list":
            schema = Schema.Array(schema);
            native = [native];
            structural = [structural];
            break;
          case "nullable":
            schema = Schema.NullOr(schema);
            break;
          case "option":
            schema = Schema.Option(schema);
            native = Option.some(native);
            structural = { _tag: "Some", value: structural };
            break;
          case "result":
            schema = Schema.Result(Schema.Boolean, schema);
            native = Result.fail(native);
            structural = { _tag: "Failure", failure: structural };
            break;
          case "struct":
            schema = Schema.Struct({ nested: schema });
            native = { nested: native };
            structural = { nested: structural };
            break;
        }
      }

      const fn = Fn.make("Nested", { input: Schema.String, output: schema, error: BadTrace });

      const logicalPlan = plan("Nested", {
        inboxes: [],
        functions: [fn],
        outboxes: [],
      });

      const codec = Schema.toCodecIso(logicalPlan.functions[0]!.output);
      const encoded = yield* Schema.encodeEffect(codec)(native);
      expect(encoded).toEqual(structural);
      const decoded = yield* Schema.decodeEffect(codec)(structural);
      expect(decoded).toEqual(native);
    }),
);

it.effect.prop(
  "keeps an unmatched join, pending outcome and successful null distinct",
  { number: Arbitrary.schema(Schema.Int) },
  ({ number }) =>
    Effect.gen(function* () {
      const codec = Parse.outcome.pipe(Schema.NullOr, Schema.toCodecIso, Schema.Array);

      const values = [
        null,
        Option.none(),
        Option.some(Result.succeed(null)),
        Option.some(Result.succeed(number)),
      ];

      const rows = yield* Schema.encodeEffect(codec)(values);

      expect(rows).toEqual([
        null,
        { _tag: "None" },
        { _tag: "Some", value: { _tag: "Success", success: null } },
        { _tag: "Some", value: { _tag: "Success", success: number } },
      ]);

      const decoded = yield* Schema.decodeEffect(codec)(rows);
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

      const decode = query.schema.pipe(Schema.toCodecIso, Schema.decodeUnknownEffect);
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
