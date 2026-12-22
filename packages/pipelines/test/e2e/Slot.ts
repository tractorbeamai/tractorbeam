import { Worker, WorkerHttp } from "@tractorbeam/pipelines";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ModelTest, worker } from "./Analytics.ts";

export function slot(url: string) {
  const Live = Layer.merge(ModelTest, WorkerHttp.layer({ url }));
  return Effect.scoped(
    Effect.gen(function* () {
      const services = yield* Layer.build(Live);
      return yield* Worker.run(worker).pipe(Effect.provideContext(services));
    }),
  );
}

if (import.meta.main) {
  await Effect.runPromise(slot(process.argv[2]!));
}
