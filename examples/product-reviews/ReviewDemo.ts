import * as NodeServices from "@effect/platform-node/NodeServices";
import { cos_sim, pipeline } from "@huggingface/transformers";
import { LocalPipelineEngine, Worker } from "@tractorbeam/sdk";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import { amazon } from "./Amazon.ts";
import {
  Embed,
  Evidence,
  ProductReviews,
  Reviews,
  Sentiment,
  SharedTradeoffs,
  Themes,
  Vocabulary,
} from "./ProductReviews.ts";

const { reviews, Annotated } = await Effect.runPromise(
  amazon(process.argv[2] ?? "customer review data").pipe(Effect.provide(NodeServices.layer)),
);

const embed = await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2", { dtype: "q8" });
let embedded = 0;

const Local = Embed.toLayer({
  batch: { maxSize: 64, maxWait: "100 millis" },
  run: (inputs) =>
    Effect.gen(function* () {
      const output = yield* Effect.promise(() =>
        embed([...inputs], { pooling: "mean", normalize: true }),
      );

      embedded += inputs.length;
      return (output.tolist() as number[][]).map((vector) => Result.succeed(vector));
    }),
});

const demo = Effect.gen(function* () {
  const app = yield* ProductReviews;
  const representatives = new Map<string, number[]>();
  const batches = [reviews.filter((_, i) => i % 2 === 0), reviews.filter((_, i) => i % 2 === 1)];

  for (const [index, batch] of batches.entries()) {
    const receipt = yield* app.send(Reviews, `reviews-${index}`, batch);
    yield* receipt.await;
    const vocabulary = yield* app.query(Vocabulary);

    // Prefer frequent names. Compare only with representatives so a chain of
    // weak matches can't merge two unrelated endpoints.
    const mappings = [];

    for (const { label, vector } of vocabulary.toSorted(
      (a, b) => b.reviews - a.reviews || a.label.localeCompare(b.label),
    )) {
      const values = [...vector];
      let theme = label;
      let best = 0.88;

      for (const [name, other] of representatives) {
        const similarity = cos_sim(values, other);

        if (similarity > best) {
          theme = name;
          best = similarity;
        }
      }

      if (theme === label) {
        representatives.set(label, values);
      }

      mappings.push({ label, theme });
    }

    if (mappings.length) {
      const update = yield* app.send(Themes, `themes-${index}`, mappings);
      yield* update.await;
    }

    const shared = yield* app.query(SharedTradeoffs);
    yield* Console.log("New reviews", batch.length, { embedded, themes: representatives.size });
    yield* Console.table(mappings.filter((m) => m.label !== m.theme));
    yield* Console.table(shared);
  }

  const counts = yield* app.query(Sentiment);
  const evidence = yield* app.query(Evidence);

  for (const [theme, rows] of Map.groupBy(counts, (row) => row.theme)) {
    yield* Console.log(theme);

    for (const { product, sentiment, reviews } of rows) {
      const example = evidence.find(
        (o) => o.theme === theme && o.product === product && o.sentiment === sentiment,
      )!;

      yield* Console.log(`  ${reviews} ${sentiment} (${example.id}): ${example.quote}`);
    }
  }
});

const Engine = LocalPipelineEngine.layerMemory(Worker.make(Annotated, Local));
const Live = ProductReviews.layer.pipe(Layer.provide(Engine));

await Effect.runPromise(demo.pipe(Effect.provide(Live)));
