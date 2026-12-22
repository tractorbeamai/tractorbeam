import { SqliteClient } from "@effect/sql-sqlite-node";
import { PipelineEngineTest } from "@tractorbeam/engine-test";
import * as LocalPipelineEngineTest from "@tractorbeam/engine-test/LocalPipelineEngineTest";
import * as SqliteComparison from "@tractorbeam/engine-test/SqliteComparison";
import { LocalPipelineEngine } from "@tractorbeam/pipelines";
import * as Layer from "effect/Layer";

const Sql = SqliteClient.layer({ filename: ":memory:" });

// The suite can build independent deployments in the same layer graph.
PipelineEngineTest.suite("local", (worker) =>
  LocalPipelineEngine.layerSql(worker).pipe(Layer.provide(Layer.fresh(Sql))),
);

PipelineEngineTest.properties("local", (pipeline) =>
  LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql)),
);

SqliteComparison.suite("local", (pipeline) =>
  LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql)),
);

// These reopen a database, so they supply one that outlives the engine.
PipelineEngineTest.durability("local", LocalPipelineEngine.layerSql, Sql);
LocalPipelineEngineTest.properties("local", LocalPipelineEngine.layerSql, Sql);
