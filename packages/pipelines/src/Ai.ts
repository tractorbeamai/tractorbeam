import * as EmbeddingModel from "effect/ai/EmbeddingModel";
import * as LanguageModel from "effect/ai/LanguageModel";
import * as Telemetry from "effect/ai/Telemetry";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { Execution } from "./Execution.ts";
import * as Fn from "./internal/fn.ts";
import { type Children, mapField, readPath } from "./internal/query/value.ts";
import type { Requirement } from "./internal/scheduling/resource.ts";

const tokens = Schema.NullOr(Schema.Int);
export const Usage = Schema.Struct({
  model: Schema.NullOr(Schema.String),
  inputTokens: Schema.NullOr(Schema.Finite),
  uncachedInputTokens: tokens,
  cacheReadTokens: tokens,
  cacheWriteTokens: tokens,
  outputTokens: tokens,
  textTokens: tokens,
  reasoningTokens: tokens,
});

type RecordUsage = (usage: typeof Usage.Type) => Effect.Effect<void, never, Execution>;
const ProviderUsage = Symbol("ProviderUsage");
type Options<I, Id extends string> = Fn.ExecutionOptions & {
  readonly resources?: readonly (Requirement<NoInfer<I>, Id> & {
    readonly [ProviderUsage]?: RecordUsage;
  })[];
};

/** Choose which resource records provider usage, independently of its input mapping. */
export function track<I, Id extends string>(
  resource: Requirement<I, Id, typeof Usage> & { readonly recordUsage: RecordUsage },
) {
  return { ...resource, [ProviderUsage]: resource.recordUsage };
}

function recorder(resources: Options<never, string>["resources"]) {
  const tracked = resources?.filter((r) => r[ProviderUsage]);

  if (tracked && tracked.length > 1) {
    throw new TypeError("Choose one resource to track AI usage");
  }

  return tracked?.[0]?.[ProviderUsage];
}

type Parts = Parameters<Telemetry.SpanTransformer>[0]["response"];

function measurement(parts: Parts) {
  const finish = parts.find((part) => part.type === "finish");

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

  if (Object.values(counts).every((n) => n === null)) {
    return;
  }

  const metadata = parts.find((part) => part.type === "response-metadata");
  return { model: metadata?.modelId ?? null, ...counts };
}

const measured = Effect.fnUntraced(function* <A extends { content: Parts }, E, R>(
  request: Effect.Effect<A, E, R>,
  record: RecordUsage,
) {
  // The finish part arrives before structured output validation can reject a paid answer.
  let usage: typeof Usage.Type | undefined;
  const previous = yield* Effect.serviceOption(Telemetry.CurrentSpanTransformer);

  const result = yield* request.pipe(
    Effect.provideService(Telemetry.CurrentSpanTransformer, (event) => {
      if (Option.isSome(previous)) {
        previous.value(event);
      }

      usage = measurement(event.response);
    }),
    Effect.result,
  );

  if (Result.isSuccess(result)) {
    usage ??= measurement(result.success.content);
  }

  if (usage) {
    yield* record(usage);
  }

  return yield* Effect.fromResult(result);
});

export function embed<const N extends string, Id extends string = never>(
  name: N,
  options: Options<string, Id> & {
    readonly batch?: NonNullable<Fn.Handler<string, unknown, never>["batch"]>;
  } = {},
) {
  const { batch, ...policy } = options;
  const record = recorder(policy.resources);

  const definition = {
    ...policy,
    input: Schema.String,
    output: Schema.Array(Schema.Finite),
    error: Schema.Literal("InferenceFailed"),
    [Fn.Operation]: { name: "Ai.Embed" },
  };

  // Effect's single-input resolver shares batches but drops the batch's usage.
  if (record || batch) {
    return Fn.make(name, {
      ...definition,
      batch: batch ?? { maxSize: 32, maxWait: 0 },
      run: (texts) =>
        Effect.gen(function* () {
          const model = yield* EmbeddingModel.EmbeddingModel;
          const { embeddings, usage } = yield* model.embedMany(texts);

          if (record && usage.inputTokens !== undefined) {
            yield* record({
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

          return embeddings.map(({ vector }) => Result.succeed(vector));
        }).pipe(Effect.mapError(() => "InferenceFailed" as const)),
    });
  }

  return Fn.make(name, {
    ...definition,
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
  Id extends string = never,
>(
  name: N,
  options: Options<I["Type"], Id> &
    Pick<Fn.Options<I, O, never>, "input" | "output" | "key"> & {
      prompt: (input: Input<I>) => ReturnType<typeof prompt>;
    },
) {
  const { input, output, prompt: build, ...policy } = options;
  const record = recorder(policy.resources);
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

        const request = LanguageModel.generateObject({
          objectName: name,
          schema: output,
          prompt: text,
        });

        const response = yield* record ? measured(request, record) : request;
        return response.value;
      }).pipe(Effect.mapError(() => "InferenceFailed" as const)),
  });
}
