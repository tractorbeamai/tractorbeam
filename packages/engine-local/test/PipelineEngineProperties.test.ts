import { SqliteClient } from "@effect/sql-sqlite-node";
import { LocalPipelineEngine } from "@tractorbeam/engine-local";
import { withStorage } from "@tractorbeam/engine-local/SnapshotStorage";
import { PipelineEngineTest } from "@tractorbeam/engine-test";
import * as LocalPipelineEngineTest from "@tractorbeam/engine-test/LocalPipelineEngineTest";
import * as SqliteComparison from "@tractorbeam/engine-test/SqliteComparison";
import * as Layer from "effect/Layer";

import * as SqlDatabase from "../src/internal/sqlDatabase.ts";

PipelineEngineTest.properties("memory", LocalPipelineEngine.layerMemory);
LocalPipelineEngineTest.properties("memory", LocalPipelineEngine.layerMemory);
SqliteComparison.suite("memory", LocalPipelineEngine.layerMemory);

const Sql = SqliteClient.layer({ filename: ":memory:" });
const sqlite = withStorage(SqlDatabase.layer.pipe(Layer.provide(Sql)));

PipelineEngineTest.properties("sqlite", sqlite);
PipelineEngineTest.durability("sqlite", LocalPipelineEngine.layerSql, Sql);
LocalPipelineEngineTest.properties("sqlite", LocalPipelineEngine.layerSql, Sql);
SqliteComparison.suite("sqlite", sqlite);
