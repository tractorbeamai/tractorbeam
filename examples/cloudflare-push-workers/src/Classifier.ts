import * as Cloudflare from "@alchemy.run/cloudflare";
import { WorkerHttp } from "@tractorbeam/pipelines";
import * as Effect from "effect/Effect";

import { Triage } from "./Triage";

export default class Classifier extends Cloudflare.Worker<Classifier>()(
  "Classifier",
  { main: import.meta.url, workersDev: false },
  Effect.gen(function* () {
    const ai = yield* Cloudflare.Workers.AI();

    const Model = ai.model({
      model: "@cf/thinkingmachines/inkling-2-small",
      parameters: { temperature: 0 },
    });

    return {
      fetch: WorkerHttp.toHttpEffect(Triage).pipe(
        Effect.flatten,
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Each request owns the handler and its model.
        Effect.provide(Model),
        Effect.scoped,
      ),
    };
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Attach Workers AI only to the classifier.
  }).pipe(Effect.provide(Cloudflare.Workers.AIBinding)),
) {}
