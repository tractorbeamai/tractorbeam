import type { Worker } from "@tractorbeam/sdk/Worker";
import * as Layer from "effect/Layer";
import type * as Rpc from "effect/rpc/Rpc";

import * as SnapshotEngine from "./internal/snapshotEngine.ts";
import * as SqlDatabase from "./internal/sqlDatabase.ts";

export function layer<R extends Rpc.Any, E, Services>(worker: Worker<R, E, Services>) {
  return SnapshotEngine.layer(worker).pipe(Layer.provide(SqlDatabase.layer));
}
