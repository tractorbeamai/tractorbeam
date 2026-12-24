import * as EmbeddingModel from "effect/ai/EmbeddingModel";
import * as LanguageModel from "effect/ai/LanguageModel";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Fn from "./internal/fn.ts";
import { type Children, mapField, readPath } from "./internal/query/value.ts";

export function embed<const N extends string>(name: N, options: Fn.ExecutionOptions = {}) {
  return Fn.make(name, {
    ...options,
    input: Schema.String,
    output: Schema.Array(Schema.Finite),
    error: Schema.Literal("InferenceFailed"),
    [Fn.Operation]: { name: "Ai.Embed" },
    run: (text) =>
      EmbeddingModel.EmbeddingModel.use((model) => model.embed(text)).pipe(
        Effect.mapBoth({
          onSuccess: (response) => response.vector,
          onFailure: () => "InferenceFailed" as const,
        }),
      ),
  });
}

const Reference = Symbol.for("@tractorbeam/pipelines/Ai/Reference");
type Ref = {
  readonly [Reference]: {
    readonly source: symbol;
    readonly schema: Schema.Schema<unknown>;
    readonly path: readonly string[];
  };
};

type Input<I> = Ref &
  ([Children<I>] extends [never]
    ? unknown
    : {
        readonly [K in keyof Children<I> & string]: Input<Children<I>[K]>;
      });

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
  options: Fn.ExecutionOptions &
    Pick<Fn.Options<I, O, never>, "input" | "output" | "key"> & {
      prompt: (input: Input<I>) => ReturnType<typeof prompt>;
    },
) {
  const { input, output, prompt: build, ...policy } = options;
  const source = Symbol(name);

  const ref = (schema: Schema.Schema<unknown>, path: string[]): Ref => ({
    [Reference]: { source, schema, path },
  });

  const { strings, refs } = build(mapField(input, ref) as Input<I>);

  const paths = refs.map(({ [Reference]: field }) => {
    if (field.source !== source) {
      throw new TypeError(`Prompt references must belong to ${name}`);
    }

    return field.path;
  });

  const encoders = refs.map((ref) =>
    ref[Reference].schema.pipe(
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
    [Fn.Operation]: { name: "Ai.GenerateObject", config: { strings, paths } },
    error: Schema.Literal("InferenceFailed"),
    run: (value) =>
      Effect.gen(function* () {
        let text = strings[0]!;

        for (const [i, path] of paths.entries()) {
          const field = readPath(value, path);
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
