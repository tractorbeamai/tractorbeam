import { OpenAiClient, OpenAiLanguageModel } from "@effect/ai-openai";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { OpenAI } from "./Library.ts";
import * as Pages from "./Pages.ts";

const Chunks = Schema.Array(Schema.Struct({ content: Schema.String }));

const ParseResponse = Schema.Struct({
  result: Schema.Union([
    Schema.Struct({ type: Schema.Literal("full"), chunks: Chunks }),
    Schema.Struct({ type: Schema.Literal("url"), url: Schema.String }),
  ]),
});

export const Reducto = Layer.effect(
  Pages.Reducto,
  Effect.gen(function* () {
    const key = yield* Config.Redacted("REDUCTO_API_KEY");
    const client = yield* HttpClient.HttpClient;

    const parse = Effect.fn("Reducto.parse")(
      function* ({ url, page }: { readonly url: string; readonly page: number }) {
        const request = HttpClientRequest.post("https://platform.reducto.ai/parse").pipe(
          HttpClientRequest.bearerToken(key),
          HttpClientRequest.bodyJsonUnsafe({
            input: url,
            settings: {
              model: "r-1",
              force_file_extension: ".pdf",
              page_range: { start: page, end: page },
            },
          }),
        );

        const { result } = yield* client
          .execute(request)
          .pipe(
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.flatMap(HttpClientResponse.schemaBodyJson(ParseResponse)),
          );

        // Large results come back as a signed URL. Request it without the API
        // key, and keep it out of the recorded error.
        const chunks =
          result.type === "full"
            ? result.chunks
            : yield* client.get(result.url).pipe(
                Effect.flatMap(HttpClientResponse.filterStatusOk),
                Effect.flatMap(HttpClientResponse.schemaBodyJson(Chunks)),
                Effect.mapError(() => "Cannot download Reducto result"),
              );

        const text = chunks
          .map((chunk) => chunk.content)
          .join("\n")
          .trim();

        if (!text) {
          return yield* Effect.fail("No text on this page");
        }

        return text;
      },
      (effect, { url, page }) =>
        Effect.mapError(effect, (error) =>
          Pages.ReductoError.make({ message: `${url}#page=${page}: ${String(error)}` }),
        ),
    );

    return { parse };
  }),
).pipe(Layer.provide(FetchHttpClient.layer));

const Model = OpenAiLanguageModel.layer({ model: "gpt-4o-mini", config: { store: false } }).pipe(
  Layer.provide(OpenAiClient.layerConfig({ apiKey: Config.Redacted("OPENAI_API_KEY") })),
  Layer.provide(FetchHttpClient.layer),
);

export const Providers = Layer.mergeAll(Model, Reducto, OpenAI.layer());
