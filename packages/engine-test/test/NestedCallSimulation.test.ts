import * as NestedCallSimulation from "@tractorbeam/engine-test/NestedCallSimulation";
import { LocalPipelineEngine } from "@tractorbeam/sdk";

NestedCallSimulation.suite("uniform order", LocalPipelineEngine.layerMemory, "uniform");

NestedCallSimulation.suite("PCT order", LocalPipelineEngine.layerMemory, {
  kind: "pct",
  depth: 3,
});
