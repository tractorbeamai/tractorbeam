import { Worker, WorkerHttp } from "@tractorbeam/sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { Analytics } from "./Analytics.ts";
import { ModelLive } from "./Handlers.ts";

export function slot(url: string) {
  const Live = Layer.merge(ModelLive, WorkerHttp.layer({ url }));
  return Effect.scoped(
    Effect.gen(function* () {
      const services = yield* Layer.build(Live);
      return yield* Worker.run(Analytics).pipe(Effect.provideContext(services));
    }),
  );
}

if (import.meta.main) {
  await Effect.runPromise(slot(process.argv[2]!));
}
