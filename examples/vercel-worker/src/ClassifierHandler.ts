import { OpenAiClient, OpenAiLanguageModel } from "@effect/ai-openai";
import { WorkerHttp } from "@tractorbeam/pipelines";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { Triage } from "./Triage";

// Vercel signs a short-lived token for the project and adds it to each request.
// AI Gateway accepts it, so the function needs no model key.
const model = (request: Request) =>
  OpenAiLanguageModel.layer({
    model: "openai/gpt-4o-mini",
    config: { store: false, temperature: 0 },
  }).pipe(
    Layer.provide(
      OpenAiClient.layer({
        apiUrl: "https://ai-gateway.vercel.sh/v1",
        apiKey: Redacted.make(request.headers.get("x-vercel-oidc-token") ?? ""),
      }),
    ),
    Layer.provide(FetchHttpClient.layer),
  );

const serve = Effect.fn("Classifier.serve")(function* (request: Request) {
  const secret = yield* Config.Redacted("CLASSIFIER_SECRET");

  if (request.headers.get("authorization") !== `Bearer ${Redacted.value(secret)}`) {
    return new Response(null, { status: 401 });
  }

  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Each request owns the handler and its token.
  const handle = yield* WorkerHttp.toWebHandler(Triage).pipe(Effect.provide(model(request)));

  return yield* Effect.promise(() => handle(request));
}, Effect.scoped);

export default {
  fetch: (request: Request) => Effect.runPromise(serve(request)),
};
