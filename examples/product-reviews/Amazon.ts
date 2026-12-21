import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { Reviews } from "./ProductReviews.ts";

// Hu and Liu's Customer Review Data (2004). Each [t] starts a new review;
// the feature annotations precede the sentence they describe.
export const amazon = Effect.fn("amazon")(function* (
  directory: string,
  reviewsPerProduct?: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = yield* fs.readDirectory(directory);
  const reviews: Array<typeof Reviews.schema.Type> = [];

  for (const file of files.toSorted()) {
    if (!file.endsWith(".txt") || file === "Readme.txt") {
      continue;
    }

    const product = file.slice(0, -4);
    const source = yield* fs.readFileString(path.join(directory, file), "latin1");

    const entries = source.split("[t]").slice(1).slice(0, reviewsPerProduct);

    for (const [index, review] of entries.entries()) {
      const text = review
        .split("\n")
        .map((line) => line.split("##")[1]?.trim())
        .filter(Boolean)
        .join("\n");

      reviews.push({ id: `${product}:${index + 1}`, product, text });
    }
  }

  if (!reviews.length) {
    return yield* Effect.fail("Expected Hu and Liu's customer review data directory");
  }

  return reviews;
});
