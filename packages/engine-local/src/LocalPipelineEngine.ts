import { withStorage } from "./internal/snapshotEngine.ts";
import * as Snapshots from "./internal/snapshots.ts";
import * as SqlDatabase from "./internal/sqlDatabase.ts";

export const layerMemory = withStorage(Snapshots.layerMemory);
export const layerSql = withStorage(SqlDatabase.layer);
