import { SqliteClient } from "@effect/sql-sqlite-node";
import { LocalPipelineEngine } from "@tractorbeam/pipelines";
import * as Layer from "effect/Layer";

import * as LocalPipelineEngineTest from "./conformance/LocalPipelineEngineTest.ts";
import * as PipelineEngineTest from "./conformance/PipelineEngineTest.ts";
import * as SqliteComparison from "./conformance/SqliteComparison.ts";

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
