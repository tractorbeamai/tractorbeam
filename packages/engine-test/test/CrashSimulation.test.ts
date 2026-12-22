import { SqliteClient } from "@effect/sql-sqlite-node";
import * as CrashSimulation from "@tractorbeam/engine-test/CrashSimulation";
import { LocalPipelineEngine } from "@tractorbeam/sdk";

const open = (filename: string) => SqliteClient.layer({ filename });

// A uniform choice spreads switches evenly. PCT concentrates a few switches
// at random depths, which finds ordering bugs that need several in a row.
CrashSimulation.suite("sqlite, uniform order", LocalPipelineEngine.layerSql, open, "uniform");

CrashSimulation.suite("sqlite, PCT order", LocalPipelineEngine.layerSql, open, {
  kind: "pct",
  depth: 3,
});
