import { SqliteClient } from "@effect/sql-sqlite-node";
import { LocalPipelineEngine } from "@tractorbeam/pipelines";

import * as PromiseSimulation from "./conformance/PromiseSimulation.ts";

PromiseSimulation.suite(
  "sqlite",
  LocalPipelineEngine.layerSql,
  (filename) => SqliteClient.layer({ filename }),
  "uniform",
);
