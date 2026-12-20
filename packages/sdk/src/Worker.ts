import type { AnyWorker } from "./internal/worker.ts";

export {
  make,
  from,
  run,
  type Client,
  type Dependencies,
  type Implemented,
  type Source,
} from "./internal/worker.ts";

export type Worker<E, Services> = AnyWorker<E, Services>;
