import * as Modal from "@alchemy.run/modal";

const Triage = Modal.Environment("Triage", {});
const Inference = Modal.App("Inference", { environment: Triage });

// Keeps the model's weights, so only the first container downloads them.
const Weights = Modal.Volume("Weights", { environment: Triage });

// Modal checks this token before a request can start a container.
export const ClassifierToken = Modal.WebhookToken("ClassifierToken", {
  scoped: true,
  environments: [Triage],
});

export const Classifier = Modal.Function("Classifier", {
  main: "./src/ClassifierServer.ts",
  app: Inference,
  // Alchemy can't upload a bundle larger than 2 MiB to Modal.
  build: { output: { minify: true } },
  // Workspaces can default to an old builder that can't start this container.
  builderVersion: "2026.10",
  gpu: "L4",
  // vLLM compiles GPU kernels at startup, so it needs gcc. It gets its own
  // environment, apart from the Python that Modal runs.
  commands: [
    "RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates gcc libc6-dev",
    "RUN python3 -m pip install --no-cache-dir uv==0.14.0",
    "RUN uv venv /opt/vllm --python python3 && uv pip install --no-cache --python /opt/vllm/bin/python vllm==0.36.0",
  ],
  mounts: [{ volume: Weights, path: "/weights" }],
  env: { HF_HOME: "/weights" },
  web: { requiresProxyAuth: true },
  // vLLM batches concurrent requests on one GPU.
  maxConcurrentInputs: 32,
  maxContainers: 1,
  scaledownWindow: 120,
  startupTimeout: "10 minutes",
});
