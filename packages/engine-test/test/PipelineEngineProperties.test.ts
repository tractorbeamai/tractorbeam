import { SqliteClient } from "@effect/sql-sqlite-node";
import { PipelineEngineTest } from "@tractorbeam/engine-test";
import * as LocalPipelineEngineTest from "@tractorbeam/engine-test/LocalPipelineEngineTest";
import * as SqliteComparison from "@tractorbeam/engine-test/SqliteComparison";
import { LocalPipelineEngine } from "@tractorbeam/sdk";
import * as Layer from "effect/Layer";

PipelineEngineTest.suite("memory", LocalPipelineEngine.layerMemory);
PipelineEngineTest.properties("memory", LocalPipelineEngine.layerMemory);
LocalPipelineEngineTest.properties("memory", LocalPipelineEngine.layerMemory);
SqliteComparison.suite("memory", LocalPipelineEngine.layerMemory);

const Sql = SqliteClient.layer({ filename: ":memory:" });

// A store takes one engine, so a test that builds two needs two databases.
PipelineEngineTest.suite("sqlite", (worker) =>
  LocalPipelineEngine.layerSql(worker).pipe(Layer.provide(Layer.fresh(Sql))),
);

PipelineEngineTest.properties("sqlite", (pipeline) =>
  LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql)),
);

PipelineEngineTest.durability("sqlite", LocalPipelineEngine.layerSql, Sql);
LocalPipelineEngineTest.properties("sqlite", LocalPipelineEngine.layerSql, Sql);

SqliteComparison.suite("sqlite", (pipeline) =>
  LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql)),
);
