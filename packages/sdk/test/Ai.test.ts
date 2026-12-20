import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect, it } from "@effect/vitest";
import { LocalPipelineEngine, Ai, Inbox, Pipeline, Query } from "@tractorbeam/sdk";
import * as LanguageModel from "effect/ai/LanguageModel";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { plan } from "../src/internal/pipeline.ts";

const Traces = Inbox.make("Traces", {
  schema: Schema.Struct({ id: Schema.String, details: Schema.Struct({ text: Schema.String }) }),
});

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

        const planned = plan(pipeline.id, pipeline).functions[0];
        expect(Schema.is(Ai.GenerateObject)(planned)).toBe(true);

        expect(planned?.config).toEqual({
          strings: ["", ":", ` ${instruction}`],
          paths: [reverse ? ["id"] : ["details", "text"], ["details", "text"]],
        });

        return Effect.gen(function* () {
          const service = yield* pipeline;
          yield* service.send(Traces, "one", [trace]);
          return yield* service.query(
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
