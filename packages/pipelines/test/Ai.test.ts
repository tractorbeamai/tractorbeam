import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect, it } from "@effect/vitest";
import { LocalPipelineEngine, Ai, Inbox, Pipeline, Query } from "@tractorbeam/pipelines";
import * as EmbeddingModel from "effect/ai/EmbeddingModel";
import * as LanguageModel from "effect/ai/LanguageModel";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const Traces = Inbox.make("Traces", {
  schema: Schema.Struct({ id: Schema.String, details: Schema.Struct({ text: Schema.String }) }),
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
        { id: "one" },
      );

      return yield* search.evaluate(
        Query.from(Traces).select((t) => ({ vector: Embed.call(t.details.text) })),
      );
    }).pipe(
      Effect.provide(LocalPipelineEngine.layerMemory(Search)),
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
    key: Arbitrary.schema(Schema.Literals(["default", "input", "id"])),
    reverse: Arbitrary.schema(Schema.Boolean),
  },
  ({ trace, question, key, reverse }) =>
    Effect.gen(function* () {
      const prompts: string[] = [];

      const model = yield* LanguageModel.make({
        generateText: ({ prompt }) =>
          Effect.sync(() => {
            for (const message of prompt.content) {
              if (message.role === "user") {
                for (const part of message.content) {
                  if (part.type === "text") {
                    prompts.push(part.text);
                  }
                }
              }
            }

            return [{ type: "text" as const, text: `{"answer":${prompts.length}}` }];
          }),
        streamText: () => Stream.empty,
      });

      const run = (instruction: string) => {
        const detect = Ai.generateObject("Detect", {
          input: Traces.schema,
          output: Schema.Struct({ answer: Schema.Int }),
          ...(key === "default" ? {} : { key: key === "input" ? key : (["id"] as const) }),
          prompt: (t) =>
            Ai.prompt`${reverse ? t.id : t.details.text}:${t.details.text} ${instruction}`,
        });

        const pipeline = Pipeline.make("Review", {
          inboxes: [Traces],
          functions: [detect],
          outboxes: [],
        });

        return Effect.gen(function* () {
          const service = yield* pipeline;
          yield* service.evaluate(Traces.insert([trace]), { id: "one" });
          return yield* service.evaluate(
            Query.from(Traces).select((t) => ({ result: detect.call(t) })),
          );
        }).pipe(
          Effect.provide(LocalPipelineEngine.layerSql(pipeline)),
          Effect.provideService(LanguageModel.LanguageModel, model),
        );
      };

      const initial = yield* run(question);
      const restored = yield* run(question);
      const changed = yield* run(`${question}!`);
      expect(initial).toEqual([{ result: { answer: 1 } }]);
      expect(restored).toEqual(initial);
      expect(changed).toEqual([{ result: { answer: key === "default" ? 2 : 1 } }]);

      const quote = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
      const left = yield* quote(reverse ? trace.id : trace.details.text);
      const right = yield* quote(trace.details.text);
      const first = `${left}:${right} ${question}`;
      expect(prompts).toEqual(key === "default" ? [first, `${first}!`] : [first]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);
