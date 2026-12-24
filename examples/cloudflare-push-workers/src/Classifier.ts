import * as Cloudflare from "@alchemy.run/cloudflare";
import { WorkerHttp } from "@tractorbeam/pipelines";
import * as OpenAiStructuredOutput from "effect/ai/OpenAiStructuredOutput";
import * as Effect from "effect/Effect";

import { Classify, Triage } from "./Triage";

// Alchemy beta.88 omits response_format. Send Inkling the same schema that
// Ai.generateObject uses to validate the answer, without changing the binding.
function withClassificationSchema(binding: Ai): Ai {
  const response_format = {
    type: "json_schema",
    json_schema: {
      name: Classify.id,
      schema: OpenAiStructuredOutput.toCodecOpenAI(Classify.output).jsonSchema,
      strict: true,
    },
  };

  const run = (model: string, inputs: object, options?: AiOptions) =>
    binding.run(model, { ...inputs, response_format }, options);

  return new Proxy(binding, {
    get: (target, key) => (key === "run" ? run : Reflect.get(target, key)),
  });
}

export default class Classifier extends Cloudflare.Worker<Classifier>()(
  "Classifier",
  { main: import.meta.url, workersDev: false },
  Effect.gen(function* () {
    const ai = yield* Cloudflare.Workers.AI();

    const Model = Cloudflare.AI.makeLanguageModelLayer({
      client: { raw: Effect.map(ai.raw, withClassificationSchema) },
      model: "@cf/thinkingmachines/inkling-2-small",
      parameters: { temperature: 0 },
    });

    return {
      fetch: WorkerHttp.toHttpEffect(Triage).pipe(
        Effect.flatten,
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Each request owns the handler and its model.
        Effect.provide(Model),
        Effect.scoped,
      ),
    };
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Attach Workers AI only to the classifier.
  }).pipe(Effect.provide(Cloudflare.Workers.AIBinding)),
) {}
