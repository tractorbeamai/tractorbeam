import * as EmbeddingModel from "effect/ai/EmbeddingModel";
import * as LanguageModel from "effect/ai/LanguageModel";
import * as Telemetry from "effect/ai/Telemetry";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { RecordUsage } from "./internal/execution/usage.ts";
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
      Effect.gen(function* () {
        const model = yield* EmbeddingModel.EmbeddingModel;
        // Only the batch response carries usage, even for a single input.
        const { embeddings, usage } = yield* model.embedMany([text]);

        if (usage.inputTokens !== undefined) {
          const record = yield* RecordUsage;

          record({
            model: null,
            inputTokens: usage.inputTokens,
            uncachedInputTokens: null,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            outputTokens: null,
            textTokens: null,
            reasoningTokens: null,
          });
        }

        return embeddings[0]!.vector;
      }).pipe(Effect.mapError(() => "InferenceFailed" as const)),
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

        const record = yield* RecordUsage;
        const previous = yield* Effect.serviceOption(Telemetry.CurrentSpanTransformer);

        // Effect exposes the finish part before it validates structured output. A
        // malformed answer can still cost tokens, even if the next try succeeds.
        const observe: Telemetry.SpanTransformer = (event) => {
          if (Option.isSome(previous)) {
            previous.value(event);
          }

          const finish = event.response.find((part) => part.type === "finish");

          if (!finish) {
            return;
          }

          const { inputTokens, outputTokens } = finish.usage;

          const counts = {
            inputTokens: inputTokens.total ?? null,
            uncachedInputTokens: inputTokens.uncached ?? null,
            cacheReadTokens: inputTokens.cacheRead ?? null,
            cacheWriteTokens: inputTokens.cacheWrite ?? null,
            outputTokens: outputTokens.total ?? null,
            textTokens: outputTokens.text ?? null,
            reasoningTokens: outputTokens.reasoning ?? null,
          };

          if (Object.values(counts).some((n) => n !== null)) {
            const metadata = event.response.find((part) => part.type === "response-metadata");
            record({ model: metadata?.modelId ?? null, ...counts });
          }
        };

        const response = yield* LanguageModel.generateObject({
          objectName: name,
          schema: output,
          prompt: text,
        }).pipe(Effect.provideService(Telemetry.CurrentSpanTransformer, observe));

        return response.value;
      }).pipe(Effect.mapError(() => "InferenceFailed" as const)),
  });
}
