import { SqliteClient } from "@effect/sql-sqlite-node";
import { LocalPipelineEngine } from "@tractorbeam/sdk";
import * as EmbeddingModel from "effect/ai/EmbeddingModel";
import * as LanguageModel from "effect/ai/LanguageModel";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  ExtractionCoverage,
  FailedExtractions,
  TopFailures,
  TraceMining,
  Traces,
} from "./TraceMining";

// Replace these two provider layers to run the same pipeline against real models.
const calls = new Map<string, number>();
const record = (name: string) => calls.set(name, (calls.get(name) ?? 0) + 1);
const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const Offline = Layer.merge(
  Layer.effect(
    LanguageModel.LanguageModel,
    LanguageModel.make({
      generateText: ({ responseFormat, prompt }) =>
        Effect.gen(function* () {
          if (responseFormat.type !== "json") {
            return yield* Effect.die(new Error("Expected structured output"));
          }

          const name = responseFormat.objectName;
          record(name);
          const text = yield* json(prompt.content);
          const stuck = text.includes("command not found");

          if (name === "ExtractFailures" && text.includes("Fix test 18")) {
            return [{ type: "text" as const, text: "{}" }];
          }

          const responses = {
            Thrashing: { detected: stuck },
            Abandonment: { detected: false },
            Hallucination: { detected: stuck },
            UnderstandTask: { category: "test repair" },
            ExtractFailures: {
              failures: [
                {
                  tool: "shell",
                  description: "Same missing binary twice",
                  evidence: "command not found",
                  severity: 0.8,
                },
                {
                  tool: "shell",
                  description: "Claimed tests passed",
                  evidence: "All green",
                  severity: 1,
                },
                {
                  tool: "shell",
                  description: "Verbose logging",
                  evidence: "--verbose",
                  severity: 0.1,
                },
              ],
            },
            Diagnose: {
              rootCause: text.includes("missing binary")
                ? "ignored missing binary"
                : "ignored test exit",
              recoverable: true,
            },
            Canonicalize: { category: "Ignored tool failure" },
          };

          if (!Object.hasOwn(responses, name)) {
            return yield* Effect.die(new Error(`Missing fixture: ${name}`));
          }

          const response = yield* json(responses[name as keyof typeof responses]);
          return [{ type: "text" as const, text: response }];
        }).pipe(Effect.orDie),
      streamText: () => Stream.empty,
    }),
  ),
  Layer.effect(
    EmbeddingModel.EmbeddingModel,
    EmbeddingModel.make({
      embedMany: ({ inputs }) =>
        Effect.sync(() => ({
          results: inputs.map(() => {
            record("Embed");
            return [0.6, 0.8];
          }),
          usage: { inputTokens: undefined },
        })),
    }),
  ),
);

function trace(i: number): typeof Traces.schema.Type {
  const result = i % 2 === 0 ? "command not found" : "tests passed";
  return {
    id: `trace-${i}`,
    model: i % 4 === 0 ? "alpha" : "beta",
    inputTokens: 400,
    outputTokens: i % 5 === 0 ? 500 : 1_500,
    messages: [
      { role: "user", content: `Fix test ${i}` },
      { role: "assistant", content: "shell: test --verbose" },
      { role: "tool", content: result },
      { role: "assistant", content: "shell: test --verbose" },
      { role: "tool", content: result },
      { role: "assistant", content: "All green" },
    ],
  };
}

const demo = Effect.gen(function* () {
  const pipeline = yield* TraceMining;

  // Pace the producer. The query never reads a clock.
  yield* Stream.range(1, 20).pipe(
    Stream.schedule(Schedule.fixed("100 millis")),
    Stream.runForEach((i) =>
      pipeline.evaluate(Traces.insert([trace(i)]), { id: `delivery-${i}`, wait: false }),
    ),
  );

  const leaders = yield* pipeline.evaluate(TopFailures);
  yield* Console.log("Top failures", leaders);
  const coverage = yield* pipeline.evaluate(ExtractionCoverage);
  const failures = yield* pipeline.evaluate(FailedExtractions);
  yield* Console.log("Extraction coverage", coverage);
  yield* Console.log("Failed extractions", failures);
  yield* Console.log("Provider inputs", Object.fromEntries(calls));
});

await Effect.runPromise(
  demo.pipe(
    Effect.provide(
      LocalPipelineEngine.layerSql(TraceMining).pipe(
        Layer.provide([Offline, SqliteClient.layer({ filename: ":memory:" })]),
      ),
    ),
  ),
);
