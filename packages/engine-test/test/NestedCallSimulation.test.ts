import * as NestedCallSimulation from "@tractorbeam/engine-test/NestedCallSimulation";
import { LocalPipelineEngine } from "@tractorbeam/sdk";

NestedCallSimulation.suite("memory, uniform order", LocalPipelineEngine.layerMemory, "uniform");

NestedCallSimulation.suite("memory, PCT order", LocalPipelineEngine.layerMemory, {
  kind: "pct",
  depth: 3,
});
