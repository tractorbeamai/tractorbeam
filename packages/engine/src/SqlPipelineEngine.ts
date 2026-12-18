import * as Worker from "@tractorbeam/sdk/Worker";
import * as Layer from "effect/Layer";

import * as SnapshotEngine from "./internal/snapshotEngine.ts";
import * as SqlDatabase from "./internal/sqlDatabase.ts";

export function layer<S extends Worker.Source>(source: S) {
  return SnapshotEngine.layer(Worker.from(source)).pipe(Layer.provide(SqlDatabase.layer));
}
