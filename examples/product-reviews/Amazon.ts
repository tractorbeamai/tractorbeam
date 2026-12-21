import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

import { type Opinion, ReadReview, type Reviews } from "./ProductReviews.ts";

// Hu and Liu's Customer Review Data (2004). Each [t] starts a new review;
// the feature annotations precede the sentence they describe.
export const amazon = Effect.fn("amazon")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = yield* fs.readDirectory(directory);
  const reviews: Array<typeof Reviews.schema.Type> = [];
  const annotations = new Map<string, Array<typeof Opinion.Type>>();

  for (const file of files.toSorted()) {
    if (!file.endsWith(".txt") || file === "Readme.txt") {
      continue;
    }

    const product = file.slice(0, -4);
    const source = yield* fs.readFileString(path.join(directory, file), "latin1");

    for (const [index, review] of source.split("[t]").slice(1).entries()) {
      const sentences: string[] = [];
      const opinions: Array<typeof Opinion.Type> = [];

      for (const line of review.split("\n")) {
        const [tags, sentence] = line.split("##");

        if (!sentence?.trim()) {
          continue;
        }

        const quote = sentence.trim();
        sentences.push(quote);

        for (const match of tags!.matchAll(/(?:^|,)\s*([^,[]+)\[([+-])\d\]/gu)) {
          opinions.push({
            label: match[1]!.trim().toLowerCase(),
            sentiment: match[2] === "+" ? "positive" : "negative",
            quote,
          });
        }
      }

      const text = sentences.join("\n");
      reviews.push({ id: `${product}:${index + 1}`, product, text });
      annotations.set(text, opinions);
    }
  }

  if (!reviews.length) {
    return yield* Effect.fail("Expected Hu and Liu's customer review data directory");
  }

  const Annotated = ReadReview.toLayer({
    batch: { maxSize: 64, maxWait: "100 millis" },
    run: (texts) =>
      Effect.succeed(texts.map((text) => Result.succeed({ opinions: annotations.get(text)! }))),
  });

  return { reviews, Annotated };
});
