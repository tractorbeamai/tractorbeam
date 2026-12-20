import { SqliteClient } from "@effect/sql-sqlite-node";
import { LocalPipelineEngine } from "@tractorbeam/engine-local";
import { PipelineEngineTest } from "@tractorbeam/engine-test";
import * as LocalPipelineEngineTest from "@tractorbeam/engine-test/LocalPipelineEngineTest";
import * as SqliteComparison from "@tractorbeam/engine-test/SqliteComparison";
import * as Layer from "effect/Layer";

PipelineEngineTest.properties("memory", LocalPipelineEngine.layerMemory);
LocalPipelineEngineTest.properties("memory", LocalPipelineEngine.layerMemory);
SqliteComparison.suite("memory", LocalPipelineEngine.layerMemory);

const Sql = SqliteClient.layer({ filename: ":memory:" });

PipelineEngineTest.properties("sqlite", (pipeline) =>
  LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql)),
);

PipelineEngineTest.durability("sqlite", LocalPipelineEngine.layerSql, Sql);
LocalPipelineEngineTest.properties("sqlite", LocalPipelineEngine.layerSql, Sql);

SqliteComparison.suite("sqlite", (pipeline) =>
  LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql)),
);
