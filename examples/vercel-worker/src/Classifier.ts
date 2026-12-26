import { Random } from "alchemy";
import * as Effect from "effect/Effect";

import { VercelFunction } from "./VercelFunction";

// The function has a public URL. Alchemy generates this secret once and gives it
// to both sides, so only the Durable Object can request a classification.
export const ClassifierSecret = Random("ClassifierSecret");

export const Classifier = Effect.gen(function* () {
  const secret = yield* ClassifierSecret;

  return yield* VercelFunction("Classifier", {
    main: "./src/ClassifierHandler.ts",
    env: { CLASSIFIER_SECRET: secret.text },
  });
});
