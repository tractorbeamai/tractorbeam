import * as SnapshotEngine from "./internal/snapshotEngine.ts";
import * as SqlDatabase from "./internal/sqlDatabase.ts";

export const layer = SnapshotEngine.withStorage(SqlDatabase.layer);
