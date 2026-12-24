import { SqliteClient } from "@effect/sql-sqlite-node";
import { LocalPipelineEngine } from "@tractorbeam/pipelines";

import * as CrashSimulation from "./conformance/CrashSimulation.ts";

const open = (filename: string) => SqliteClient.layer({ filename });

// A uniform choice spreads switches evenly. PCT concentrates a few switches
// at random depths, which finds ordering bugs that need several in a row.
CrashSimulation.suite("uniform order", LocalPipelineEngine.layerSql, open, "uniform");

CrashSimulation.suite("PCT order", LocalPipelineEngine.layerSql, open, {
  kind: "pct",
  depth: 3,
});
