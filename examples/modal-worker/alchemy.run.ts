import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Modal from "@alchemy.run/modal";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import Api from "./src/Api";
import { Classifier } from "./src/Classifier";

export const Providers = Modal.providers().pipe(Layer.provideMerge(Cloudflare.providers()));

export default Alchemy.Stack(
  "TractorbeamTriageModal",
  { providers: Providers, state: Cloudflare.state() },
  Effect.gen(function* () {
    const api = yield* Api;
    const classifier = yield* Classifier;
    return { url: api.url.as<string>(), classifierUrl: classifier.url.as<string>() };
  }),
);
