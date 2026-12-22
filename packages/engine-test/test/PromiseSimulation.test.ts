import { SqliteClient } from "@effect/sql-sqlite-node";
import * as PromiseSimulation from "@tractorbeam/engine-test/PromiseSimulation";
import { LocalPipelineEngine } from "@tractorbeam/sdk";

PromiseSimulation.suite(
  "sqlite",
  LocalPipelineEngine.layerSql,
  (filename) => SqliteClient.layer({ filename }),
  "uniform",
);
