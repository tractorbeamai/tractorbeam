import * as NodeServices from "@effect/platform-node/NodeServices";
import { pipeline } from "@huggingface/transformers";
import { LocalPipelineEngine, Worker } from "@tractorbeam/sdk";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import { amazon } from "./Amazon.ts";
import {
  Embed,
  ProductReviews,
  ResolveThemes,
  Reviews,
  Sentiment,
  SharedTradeoffs,
  Themes,
} from "./ProductReviews.ts";

const { reviews, Annotated } = await Effect.runPromise(
  amazon(process.argv[2] ?? "customer review data").pipe(Effect.provide(NodeServices.layer)),
);

const embed = await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2", { dtype: "q8" });
let embedded = 0;

const Local = Embed.toLayer({
  batch: { maxSize: 64, maxWait: "100 millis" },
  run: (inputs) =>
    // MiniLM's dynamic quantization otherwise depends on the other labels in the batch.
    Effect.forEach(
      inputs,
      (label) =>
        Effect.gen(function* () {
          const output = yield* Effect.promise(() =>
            embed(label, { pooling: "mean", normalize: true }),
          );

          embedded++;
          return Result.succeed(Array.from(output.data as Float32Array));
        }),
      { concurrency: 1 },
    ),
});

const demo = Effect.gen(function* () {
  const app = yield* ProductReviews;
  const batches = [reviews.filter((_, i) => i % 2 === 0), reviews.filter((_, i) => i % 2 === 1)];

  for (const [index, batch] of batches.entries()) {
    const receipt = yield* app.send(Reviews, `reviews-${index}`, batch);
    yield* receipt.await;
    const { rows: mappings } = yield* app.snapshot(Themes);
    const shared = yield* app.query(SharedTradeoffs);
    yield* Console.log("New reviews", batch.length, { embedded, labels: mappings.length });
    yield* Console.table(mappings.filter((m) => m.label !== m.theme));
    yield* Console.table(shared);
  }

  const counts = yield* app.query(Sentiment);

  for (const [theme, rows] of Map.groupBy(counts, (row) => row.theme)) {
    yield* Console.log(theme);

    for (const { sentiment, reviews, evidence } of rows) {
      const example = evidence[0]!;

      yield* Console.log(`  ${reviews} ${sentiment} (${example.id}): ${example.quote}`);
    }
  }
});

const Engine = LocalPipelineEngine.layerMemory(Worker.make(Annotated, Local, ResolveThemes));
const Live = ProductReviews.layer.pipe(Layer.provide(Engine));

await Effect.runPromise(demo.pipe(Effect.provide(Live)));
