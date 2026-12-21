import type { AnyWorker } from "./internal/worker.ts";
import type { Procedure } from "./internal/workerProtocol.ts";

export { make, from, run, type Client, type LocalRequirements } from "./internal/worker.ts";

export type Worker<E, Services, Resources extends string = never> = AnyWorker<
  E,
  Services,
  Procedure,
  Resources
>;
