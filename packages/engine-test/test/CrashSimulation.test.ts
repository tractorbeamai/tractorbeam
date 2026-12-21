import { SqliteClient } from "@effect/sql-sqlite-node";
import * as CrashSimulation from "@tractorbeam/engine-test/CrashSimulation";
import { LocalPipelineEngine } from "@tractorbeam/sdk";

CrashSimulation.suite("sqlite", LocalPipelineEngine.layerSql, (filename) =>
  SqliteClient.layer({ filename }),
);
