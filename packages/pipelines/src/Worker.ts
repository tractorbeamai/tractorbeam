import type { Procedure } from "./internal/worker/protocol.ts";
import type { AnyWorker } from "./internal/worker/worker.ts";

export { run, type Client } from "./internal/worker/outbound.ts";
export { make, from, type LocalRequirements } from "./internal/worker/worker.ts";

export type Worker<E, Services, Resources extends string = never> = AnyWorker<
  E,
  Services,
  Procedure,
  Resources
>;
