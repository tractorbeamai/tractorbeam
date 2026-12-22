import { SqliteClient } from "@effect/sql-sqlite-node";
import { PipelineEngineTest } from "@tractorbeam/engine-test";
import * as LocalPipelineEngineTest from "@tractorbeam/engine-test/LocalPipelineEngineTest";
import * as SqliteComparison from "@tractorbeam/engine-test/SqliteComparison";
import { LocalPipelineEngine } from "@tractorbeam/pipelines";

PipelineEngineTest.suite("local", LocalPipelineEngine.layerMemory);
PipelineEngineTest.properties("local", LocalPipelineEngine.layerMemory);
SqliteComparison.suite("local", LocalPipelineEngine.layerMemory);

// These reopen a database, so they supply one that outlives the engine.
const Sql = SqliteClient.layer({ filename: ":memory:" });
PipelineEngineTest.durability("local", LocalPipelineEngine.layerSql, Sql);
LocalPipelineEngineTest.properties("local", LocalPipelineEngine.layerSql, Sql);
