import * as EmbeddingModel from "effect/ai/EmbeddingModel";
import * as LanguageModel from "effect/ai/LanguageModel";
import type * as Response from "effect/ai/Response";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { Execution } from "./Execution.ts";
import * as Fn from "./internal/fn.ts";
import { type Children, mapField, readPath } from "./internal/query/value.ts";
import {
  resolveResources,
  type Requirement,
  type Resources,
} from "./internal/scheduling/resource.ts";

export const Request = Schema.Struct({ estimatedInputTokens: Schema.Natural });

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
type Options<I, Id extends string> = Fn.ExecutionOptions &
  Resources<I, Id> &
  Pick<Fn.Options<Schema.Top, Schema.Top, Schema.Top>, "retry" | "version">;

function recorder(resources: readonly Requirement<never>[]): RecordUsage | undefined {
  const tracked = resources.filter(({ resource }) => resource.usageSchema === Usage);

  if (tracked.length > 1) {
    throw new TypeError("Only one resource can declare usage: Ai.Usage per AI function");
  }

  return tracked[0]?.resource.recordUsage;
}

type Parts = readonly (Response.PartEncoded | Response.Part<{}>)[];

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

  const result = yield* request.pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- The observer belongs to this request alone.
    Effect.provide(
      // oxlint-disable-next-line effecttsgo/experimental-api-usage -- This hook composes with existing telemetry before decoding.
      LanguageModel.layerProviderTransformer({
        generateText: (send) =>
          Effect.tap(send, (parts) =>
            Effect.sync(() => {
              usage = measurement(parts);
            }),
          ),
        streamText: (stream) => stream,
      }),
    ),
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
  const resources = resolveResources(Schema.String, policy.resources);
  const record = recorder(resources);

  const definition = {
    ...policy,
    resources,
    input: Schema.String,
    output: Schema.Array(Schema.Finite),
    error: Schema.Literal("InferenceFailed"),
    [Fn.Operation]: { name: "Ai.Embed" },
  };

  // Only an explicit batch may bypass the model's single-input resolver and its batchKey.
  if (batch) {
    return Fn.make(name, {
      ...definition,
      batch,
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
  const resources = resolveResources(input, policy.resources);
  const record = recorder(resources);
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
    resources,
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
