import { SqliteClient } from "@effect/sql-sqlite-node";
import { SqlPipelineEngine } from "@tractorbeam/engine-sql";
import { PipelineEngineTest } from "@tractorbeam/engine-test";

PipelineEngineTest.properties(
  "sqlite",
  SqlPipelineEngine.layer,
  SqliteClient.layer({ filename: ":memory:" }),
);
