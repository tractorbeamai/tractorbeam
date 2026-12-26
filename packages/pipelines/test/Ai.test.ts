import { expect, it } from "@effect/vitest";
import { LocalPipelineEngine, Ai, Inbox, Pipeline, Query } from "@tractorbeam/pipelines";
import * as EmbeddingModel from "effect/ai/EmbeddingModel";
import * as LanguageModel from "effect/ai/LanguageModel";
import * as Prompt from "effect/ai/Prompt";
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

it.effect.prop(
  "a changed prompt reuses a stored answer only with an explicit input key",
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
      expect(prompts).toHaveLength(4);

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
        ...initial,
        ByPrompt: Prompt.make(`ByPrompt ${left}:${right} ${question}!`),
      });
    }).pipe(Effect.provide(Sql)),
  // Each case opens the engine three times and checks every kind of key.
  { arbitrary: { runs: 7 }, timeout: 15_000 },
);
