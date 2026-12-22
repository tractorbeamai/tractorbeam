import { OpenAiClient, OpenAiEmbeddingModel, OpenAiLanguageModel } from "@effect/ai-openai";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { LocalPipelineEngine } from "@tractorbeam/sdk";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";

import { amazon } from "./Amazon";
import {
  ModelCalls,
  ProductReviews,
  Reviews,
  Sentiment,
  SharedTradeoffs,
  Themes,
} from "./ProductReviews";

const directory = Config.String("REVIEWS_DIRECTORY").pipe(
  Config.withDefault("customer review data"),
);

const reviewsPerProduct = 4;

const Models = Layer.merge(
  OpenAiLanguageModel.layer({ model: "gpt-4o-mini", config: { store: false } }),
  OpenAiEmbeddingModel.layer({ model: "text-embedding-3-small", config: { dimensions: 256 } }),
).pipe(
  Layer.provide(OpenAiClient.layerConfig({ apiKey: Config.Redacted("OPENAI_API_KEY") })),
  Layer.provide(FetchHttpClient.layer),
);

const demo = Effect.gen(function* () {
  const app = yield* ProductReviews;
  const path = yield* directory;
  const reviews = yield* amazon(path, reviewsPerProduct);
  yield* app.evaluate(Reviews.insert(reviews), { id: "amazon" });

  for (const [name, query] of Object.entries(ModelCalls)) {
    const calls = yield* app.evaluate(query);
    yield* Console.log(name, calls);

    if (calls.some((c) => c.status !== "Succeeded")) {
      return yield* Effect.fail(`Incomplete ${name} results. Check your OpenAI API key and quota.`);
    }
  }

  const { rows: mappings } = yield* app.snapshot(Themes);
  const shared = yield* app.evaluate(SharedTradeoffs);
  yield* Console.log({ reviews: reviews.length, labels: mappings.length });
  yield* Console.table(mappings.filter((m) => m.label !== m.theme));
  yield* Console.table(shared);

  const counts = yield* app.evaluate(Sentiment);

  if (!counts.length) {
    yield* Console.log("No theme drew both praise and criticism on at least two products.");
  }

  for (const { theme, sentiment, reviews, evidence } of counts) {
    const example = evidence[0]!;
    yield* Console.log(`${theme}: ${reviews} ${sentiment} (${example.id}): ${example.quote}`);
  }
});

const Live = LocalPipelineEngine.layerSql(ProductReviews).pipe(
  Layer.provide([Models, SqliteClient.layer({ filename: ":memory:" })]),
);

await Effect.runPromise(demo.pipe(Effect.provide([Live, NodeServices.layer])));
