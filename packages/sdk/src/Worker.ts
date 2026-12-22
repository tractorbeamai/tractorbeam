import type { Procedure } from "./internal/physicalRpc.ts";
import type { AnyWorker } from "./internal/worker.ts";

export { run, type Client } from "./internal/outboundWorker.ts";
export { make, from, type LocalRequirements } from "./internal/worker.ts";

export type Worker<E, Services, Resources extends string = never> = AnyWorker<
  E,
  Services,
  Procedure,
  Resources
>;
