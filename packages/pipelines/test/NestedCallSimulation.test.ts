import { SqliteClient } from "@effect/sql-sqlite-node";
import { LocalPipelineEngine } from "@tractorbeam/pipelines";
import * as Layer from "effect/Layer";

import * as NestedCallSimulation from "./conformance/NestedCallSimulation.ts";

const Sql = SqliteClient.layer({ filename: ":memory:" });

NestedCallSimulation.suite(
  "uniform order",
  (pipeline) => LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql)),
  "uniform",
);

NestedCallSimulation.suite(
  "PCT order",
  (pipeline) => LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql)),
  {
    kind: "pct",
    depth: 3,
  },
);
