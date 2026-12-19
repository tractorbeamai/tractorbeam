import { withStorage } from "@tractorbeam/engine/SnapshotStorage";

import * as SqlDatabase from "./internal/sqlDatabase.ts";

export const layer = withStorage(SqlDatabase.layer);
