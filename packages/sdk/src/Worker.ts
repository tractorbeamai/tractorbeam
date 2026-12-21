import type { AnyWorker } from "./internal/worker.ts";

export { make, from, run, type Client } from "./internal/worker.ts";

export type Worker<E, Services> = AnyWorker<E, Services>;
