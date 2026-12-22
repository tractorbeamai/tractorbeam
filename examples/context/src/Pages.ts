import { Fn, Inbox } from "@tractorbeam/pipelines";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const Page = Schema.Struct({ url: Schema.String, page: Schema.Int });
export const Pages = Inbox.make("Pages", { schema: Page });

export class ReductoKey extends Context.Service<ReductoKey, Redacted.Redacted<string>>()(
  "@tractorbeam/example-context/Pages/ReductoKey",
) {}

const Chunks = Schema.Array(Schema.Struct({ content: Schema.String }));

const ParseResponse = Schema.Struct({
  result: Schema.Union([
    Schema.Struct({ type: Schema.Literal("full"), chunks: Chunks }),
    Schema.Struct({ type: Schema.Literal("url"), url: Schema.String }),
  ]),
});

export const ReadPage = Fn.make("ReadPage", {
  input: Page,
  output: Schema.String,
  error: Schema.String,
  timeout: "2 minutes",
  run: ({ url, page }) =>
    Effect.gen(function* () {
      const key = yield* ReductoKey;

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

      const { result } = yield* HttpClient.execute(request).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(ParseResponse)),
      );

      const chunks =
        result.type === "full"
          ? result.chunks
          : yield* HttpClient.get(result.url).pipe(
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
    }).pipe(Effect.mapError((error) => `${url}#page=${page}: ${String(error)}`)),
});
