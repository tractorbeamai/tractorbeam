import * as LanguageModel from "effect/ai/LanguageModel";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Fn from "./Fn.ts";
import * as Query from "./internal/query.ts";

export const GenerateObject = Schema.TaggedStruct("Ai.GenerateObject", {
  config: Schema.Struct({
    strings: Schema.Array(Schema.String),
    paths: Schema.String.pipe(Schema.Array, Schema.Array),
  }).check(
    Schema.makeFilter(
      ({ strings, paths }) =>
        strings.length === paths.length + 1 ||
        "Expected one more text segment than input references",
    ),
  ),
});

export const Embed = Schema.TaggedStruct("Ai.Embed", {});

type Ref = {
  readonly [Query.ExpressionTypeId]: {
    readonly relation: string;
    readonly schema: Schema.Schema<unknown>;
    readonly node: { readonly path: readonly string[] };
  };
};

type FieldsOf<I> = I extends { fields: infer F extends Query.Fields } ? F : {};
type Input<I> = Ref & Query.Columns<string, FieldsOf<I>>;

// Fold static substitutions into the text. Only input references vary between calls.
export function prompt(strings: TemplateStringsArray, ...values: readonly (Ref | string)[]) {
  const text = [strings[0]!];
  const refs: Ref[] = [];

  for (const [i, value] of values.entries()) {
    if (typeof value === "string") {
      text[refs.length] += value + strings[i + 1]!;
    } else {
      refs.push(value);
      text.push(strings[i + 1]!);
    }
  }

  return { strings: text, refs };
}

export function generateObject<
  const N extends string,
  I extends Schema.Codec<unknown>,
  O extends Schema.Codec<Record<string, unknown>>,
>(
  name: N,
  options: Fn.Execution &
    Pick<Fn.Options<I, O, never>, "input" | "output" | "key"> & {
      prompt: (input: Input<I>) => ReturnType<typeof prompt>;
    },
) {
  const { input, output, prompt: build, ...policy } = options;
  const row = { [Query.ExpressionTypeId]: { relation: name, schema: input, node: { path: [] } } };
  const fields = ("fields" in input ? input.fields : {}) as FieldsOf<I>;
  const { strings, refs } = build(Object.assign(row, Query.columns(name, fields)));

  const paths = refs.map(({ [Query.ExpressionTypeId]: { relation, node } }) => {
    if (relation !== name) {
      throw new TypeError(`Prompt references must belong to ${name}`);
    }

    return node.path;
  });

  const encoders = refs.map((ref) =>
    ref[Query.ExpressionTypeId].schema.pipe(
      Schema.toType,
      Schema.toCodecJson,
      Schema.fromJsonString,
      Schema.encodeEffect,
    ),
  );

  return Fn.make(name, {
    ...policy,
    input,
    output,
    ...GenerateObject.make({ config: { strings, paths } }),
    error: Schema.Literal("InferenceFailed"),
    run: (value) =>
      Effect.gen(function* () {
        let text = strings[0]!;

        for (const [i, path] of paths.entries()) {
          const field = path.reduce<unknown>((v, k) => Reflect.get(v as object, k), value);
          const json = yield* encoders[i]!(field);
          text += json + strings[i + 1]!;
        }

        const response = yield* LanguageModel.generateObject({
          objectName: name,
          schema: output,
          prompt: text,
        });

        return response.value;
      }).pipe(Effect.mapError(() => "InferenceFailed" as const)),
  });
}
