import { expect, it } from "@effect/vitest";
import { LocalPipelineEngine, Ai, Inbox, Pipeline, Query, Resource } from "@tractorbeam/pipelines";
import * as AiError from "effect/ai/AiError";
import * as EmbeddingModel from "effect/ai/EmbeddingModel";
import * as LanguageModel from "effect/ai/LanguageModel";
import * as Prompt from "effect/ai/Prompt";
import * as Telemetry from "effect/ai/Telemetry";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { Sql } from "./sqlite.ts";

const Traces = Inbox.make("Traces", {
  schema: Schema.Struct({ id: Schema.String, details: Schema.Struct({ text: Schema.String }) }),
  key: (row) => row.id,
});

it("prompts cannot borrow references from a different input with the same function name", () => {
  const options = { input: Traces.schema, output: Schema.Struct({ answer: Schema.Int }) };
  let saved: ReturnType<typeof Ai.prompt>;

  Ai.generateObject("Detect", {
    ...options,
    prompt: (t) => {
      saved = Ai.prompt`${t.details.text}`;
      return saved;
    },
  });

  expect(() => Ai.generateObject("Detect", { ...options, prompt: () => saved })).toThrow(
    /belong to Detect/,
  );
});

it.effect("two traces with the same text share one embedding", () =>
  Effect.gen(function* () {
    const inputs: string[] = [];

    const model = yield* EmbeddingModel.make({
      embedMany: (request) =>
        Effect.sync(() => {
          inputs.push(...request.inputs);
          return {
            results: request.inputs.map(() => [0.6, -0.8]),
            usage: { inputTokens: undefined },
          };
        }),
    });

    const Embed = Ai.embed("Embed");
    const Search = Pipeline.make("Search", { inboxes: [Traces], functions: [Embed], outboxes: [] });

    const rows = yield* Effect.gen(function* () {
      const search = yield* Search;

      yield* search.evaluate(
        Traces.insert(["a", "b"].map((id) => ({ id, details: { text: "timeout" } }))),
      );

      return yield* search.evaluate(
        Query.from(Traces).select((t) => ({ vector: Embed.call(t.details.text) })),
      );
    }).pipe(
      Effect.provide(LocalPipelineEngine.layerSql(Search).pipe(Layer.provide(Sql))),
      Effect.provideService(EmbeddingModel.EmbeddingModel, model),
    );

    expect(rows).toEqual([{ vector: [0.6, -0.8] }, { vector: [0.6, -0.8] }]);
    expect(inputs).toEqual(["timeout"]);
  }),
);

it("rejects ambiguous AI usage attribution", () => {
  const a = Resource.make("A", { usage: Ai.Usage });
  const b = Resource.make("B", { usage: Ai.Usage });

  expect(() => Ai.embed("Embed", { resources: [a, b] })).toThrow(/one resource/);
});

it.effect("usage recording respects the embedding model's request isolation", () =>
  Effect.gen(function* () {
    const account = Resource.make("Account", { usage: Ai.Usage });
    const embed = Ai.embed("Embed", { resources: [account] });
    const texts = Inbox.make("Texts", { initial: [{ text: "good" }, { text: "bad" }] });

    const search = Pipeline.make("Search", {
      inboxes: [texts],
      functions: [embed],
      resources: [account],
    });

    const model = yield* EmbeddingModel.make({
      batchKey: () => Symbol(),
      embedMany: ({ inputs }) =>
        inputs.includes("bad")
          ? Effect.fail(
              AiError.make({
                module: "Test",
                method: "embedMany",
                reason: AiError.InvalidOutputError.make({ description: "Bad input" }),
              }),
            )
          : Effect.succeed({ results: inputs.map(() => [1]), usage: { inputTokens: 3 } }),
    });

    yield* Effect.gen(function* () {
      const service = yield* search;

      const rows = yield* service.evaluate(
        Query.from(texts).select((t) => ({ text: t.text, vector: embed.call(t.text) })),
      );

      expect(rows).toEqual([{ text: "good", vector: [1] }]);
      const usage = yield* service.evaluate(Query.from(account.usage).select((u) => u.amount));
      expect(usage).toEqual([]);
    }).pipe(
      Effect.provide(
        LocalPipelineEngine.layerSql(search).pipe(Layer.provide([Sql, account.layer()])),
      ),
      Effect.provideService(EmbeddingModel.EmbeddingModel, model),
    );
  }),
);

it.effect("records a provider batch once, even when several rows reuse its vectors", () =>
  Effect.gen(function* () {
    const account = Resource.make("Account", { usage: Ai.Usage });
    const embed = Ai.embed("Embed", { resources: [account], batch: { maxSize: 8, maxWait: 0 } });

    const search = Pipeline.make("Search", {
      inboxes: [Traces],
      functions: [embed],
      resources: [account],
    });

    const sizes: number[] = [];

    const model = yield* EmbeddingModel.make({
      embedMany: ({ inputs }) =>
        Effect.sync(() => {
          sizes.push(inputs.length);
          return {
            results: inputs.map((text) => [text.length]),
            usage: { inputTokens: sizes.length === 1 ? 17 : undefined },
          };
        }),
    });

    yield* Effect.gen(function* () {
      const service = yield* search;

      yield* service.evaluate(
        Traces.insert(["a", "bbb", "a"].map((text, i) => ({ id: String(i), details: { text } }))),
      );

      const query = Query.from(Traces).select((t) => ({ vector: embed.call(t.details.text) }));
      const vectors = yield* service.evaluate(query);
      expect(vectors.map((v) => v.vector[0]).toSorted()).toEqual([1, 1, 3]);
      yield* service.evaluate(Traces.insert([{ id: "new", details: { text: "more" } }]));
      yield* service.evaluate(query);
      const rows = yield* service.evaluate(Query.from(account.usage).select((c) => c.amount));
      expect(sizes).toEqual([2, 1]);
      expect(rows).toMatchObject([{ inputTokens: 17, outputTokens: null, model: null }]);
    }).pipe(
      Effect.provide(
        LocalPipelineEngine.layerSql(search).pipe(Layer.provide([Sql, account.layer()])),
      ),
      Effect.provideService(EmbeddingModel.EmbeddingModel, model),
    );
  }),
);

it.effect("reports invalid answers and retries only to the bound resource", () =>
  Effect.gen(function* () {
    const account = Resource.make("Account", {
      request: Ai.Request,
      usage: Ai.Usage,
    });

    const other = Resource.make("Other", { usage: Schema.Struct(Ai.Usage.fields) });

    const docs = Inbox.make("Docs", {
      schema: Schema.Struct({ text: Schema.String, estimate: Schema.Int }),
      initial: [{ text: "timeout", estimate: 120 }],
    });

    let declarations = 0;

    const detect = Ai.generateObject("Detect", {
      input: docs.schema,
      output: Schema.Struct({ answer: Schema.Int }),
      retry: { maxAttempts: 2 },
      resources: (doc) => {
        declarations++;
        return [other, account.request({ estimatedInputTokens: doc.estimate })];
      },
      prompt: (d) => Ai.prompt`${d.text}`,
    });

    const pipeline = Pipeline.make("Review", {
      inboxes: [docs],
      functions: [detect],
      resources: [account, other],
    });

    let calls = 0;
    let spans = 0;

    const model = yield* LanguageModel.make({
      generateText: () =>
        Effect.sync(() => [
          { type: "response-metadata" as const, modelId: "test-model" },
          { type: "text" as const, text: ++calls === 1 ? "{}" : '{"answer":1}' },
          {
            type: "finish" as const,
            reason: "stop" as const,
            usage: {
              inputTokens: { total: 13, uncached: 9, cacheRead: 4, cacheWrite: 0 },
              outputTokens: {
                total: calls === 1 ? undefined : 5,
                text: undefined,
                reasoning: undefined,
              },
            },
          },
        ]),
      streamText: () => Stream.empty,
    }).pipe(
      Effect.provideService(Telemetry.CurrentSpanTransformer, () => {
        spans++;
      }),
    );

    const run = Effect.gen(function* () {
      const service = yield* pipeline;

      const results = yield* service.evaluate(
        Query.from(docs).select((row) => ({ result: detect.call(row) })),
      );

      expect(results).toEqual([{ result: { answer: 1 } }]);

      const untracked = yield* service.evaluate(Query.from(other.usage).select((c) => c.amount));

      expect(untracked).toEqual([]);
      return yield* service.evaluate(Query.from(account.usage).select((c) => c.amount));
    }).pipe(
      Effect.provide(
        LocalPipelineEngine.layerSql(pipeline).pipe(
          Layer.provide([account.layer(), other.layer()]),
        ),
      ),
      Effect.provideService(LanguageModel.LanguageModel, model),
      Pipeline.withReport,
    );

    const first = yield* run;
    const reused = yield* run;
    expect(declarations).toBe(1);
    expect(calls).toBe(2);
    expect(spans).toBe(2);
    expect(first.report.usage).toHaveLength(2);
    expect(reused.report.usage).toEqual([]);
    expect(reused.value).toHaveLength(2);

    expect(reused.value).toContainEqual(
      expect.objectContaining({ model: "test-model", outputTokens: null, cacheWriteTokens: 0 }),
    );

    expect(reused.value).toContainEqual(
      expect.objectContaining({ inputTokens: 13, cacheReadTokens: 4, outputTokens: 5 }),
    );
  }).pipe(Effect.provide(Sql)),
);

it.effect.prop(
  "a changed prompt invalidates stored answers for default, whole-input and field keys",
  {
    trace: Arbitrary.schema(Traces.schema),
    question: Arbitrary.schema(Schema.String),
    reverse: Arbitrary.schema(Schema.Boolean),
  },
  ({ trace, question, reverse }) =>
    Effect.gen(function* () {
      const prompts: Prompt.Prompt[] = [];

      // Each answer is the position of the prompt that produced it.
      const model = yield* LanguageModel.make({
        generateText: ({ prompt }) =>
          Effect.sync(() => {
            const answer = prompts.push(prompt) - 1;
            return [{ type: "text" as const, text: `{"answer":${answer}}` }];
          }),
        streamText: () => Stream.empty,
      });

      const run = (instruction: string) => {
        const detect = <N extends string>(name: N, key?: "input" | readonly ["id"]) =>
          Ai.generateObject(name, {
            input: Traces.schema,
            output: Schema.Struct({ answer: Schema.Int }),
            ...(key && { key }),
            prompt: (t) =>
              Ai.prompt`${name} ${reverse ? t.id : t.details.text}:${t.details.text} ${instruction}`,
          });

        const byPrompt = detect("ByPrompt");
        const byInput = detect("ByInput", "input");
        const byId = detect("ById", ["id"]);

        const pipeline = Pipeline.make("Review", {
          inboxes: [Traces],
          functions: [byPrompt, byInput, byId],
          outboxes: [],
        });

        return Effect.gen(function* () {
          const service = yield* pipeline;
          yield* service.evaluate(Traces.insert([trace]));

          const [row] = yield* service.evaluate(
            Query.from(Traces).select((t) => ({
              ByPrompt: byPrompt.call(t),
              ByInput: byInput.call(t),
              ById: byId.call(t),
            })),
          );

          return Record.map(row!, ({ answer }) => prompts[answer]);
        }).pipe(
          Effect.provide(LocalPipelineEngine.layerSql(pipeline)),
          Effect.provideService(LanguageModel.LanguageModel, model),
        );
      };

      const initial = yield* run(question);
      const restored = yield* run(question);
      expect(prompts).toHaveLength(3);
      const changed = yield* run(`${question}!`);
      expect(prompts).toHaveLength(6);

      const quote = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
      const left = yield* quote(reverse ? trace.id : trace.details.text);
      const right = yield* quote(trace.details.text);
      const sent = (name: string) => Prompt.make(`${name} ${left}:${right} ${question}`);

      expect(initial).toEqual({
        ByPrompt: sent("ByPrompt"),
        ByInput: sent("ByInput"),
        ById: sent("ById"),
      });

      expect(restored).toEqual(initial);

      expect(changed).toEqual({
        ByPrompt: Prompt.make(`ByPrompt ${left}:${right} ${question}!`),
        ByInput: Prompt.make(`ByInput ${left}:${right} ${question}!`),
        ById: Prompt.make(`ById ${left}:${right} ${question}!`),
      });
    }).pipe(Effect.provide(Sql)),
  // Each case opens the engine three times and checks every kind of key.
  { arbitrary: { runs: 7 }, timeout: 15_000 },
);
