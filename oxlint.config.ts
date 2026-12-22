import { core, effect, options, stylistic, vitest } from "@tractorbeam/oxlint-config";
import { defineConfig } from "oxlint";
export default defineConfig({
  extends: [core, stylistic, vitest, effect()],
  options,
  plugins: [],
  overrides: [
    // Effect-style exports use a wildcard with explicit null exclusions for
    // internal paths and indexes. Landmines only checks the wildcard target.
    { files: ["packages/**"], rules: { "landmines/package-exports": "off" } },
    // Public modules re-export internal ones, so an internal import of a public
    // declaration would point back up.
    {
      files: ["packages/sdk/src/**"],
      rules: {
        "eslint/no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: ["../Fn.ts", "../Outbox.ts", "../../Fn.ts", "../../Outbox.ts"],
                caseSensitive: true,
                message: "Import the internal fn or outbox module.",
              },
              {
                group: ["**/sqlite/query.ts"],
                message: "Use Database. Only the SQLite implementation compiles queries to SQL.",
              },
            ],
          },
        ],
      },
    },
    // Functions and outboxes both build on these modules. An import of either
    // one, even of a type, would tie the two together. The list includes
    // everything these modules import, so the rule also holds transitively.
    {
      files: [
        "engineError",
        "evaluation",
        "execution",
        "logicalCall",
        "physicalCall",
        "physicalRpc",
        "query",
        "retry",
        "value",
        "workerProtocol",
      ].map((name) => `packages/sdk/src/internal/${name}.ts`),
      rules: {
        "eslint/no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: [
                  "./*",
                  "../*",
                  "!./engineError.ts",
                  "!./evaluation.ts",
                  "!./execution.ts",
                  "!./logicalCall.ts",
                  "!./physicalCall.ts",
                  "!./physicalRpc.ts",
                  "!./query.ts",
                  "!./retry.ts",
                  "!./value.ts",
                ],
                message: "Shared execution modules can import only each other.",
              },
            ],
          },
        ],
      },
    },
    // Each it.effect is a runtime entry point that provides the layers under test.
    {
      files: [
        "**/test/*.test.ts",
        "packages/engine-test/src/PipelineEngineTest.ts",
        "packages/engine-test/src/LocalPipelineEngineTest.ts",
        "packages/engine-test/src/SqliteComparison.ts",
        "packages/engine-test/src/CrashSimulation.ts",
        "packages/engine-test/src/NestedCallSimulation.ts",
        "packages/engine-test/src/PromiseSimulation.ts",
        "packages/engine-test/src/internal/simulate.ts",
        "packages/engine-test/src/internal/properties.ts",
      ],
      rules: { "effecttsgo/strict-effect-provide": "off" },
    },
    // Vitest registers tests synchronously while it collects a file, so the
    // property setup reads its regression files and settings with Node's APIs
    // there instead of through an Effect runtime. It runs test bodies, whose
    // errors it can't name, and `vi.mock` takes an async factory.
    {
      files: ["packages/testing/src/setup.ts", "packages/testing/src/internal/regressions.ts"],
      rules: {
        "effecttsgo/any-unknown-in-error-context": "off",
        "effecttsgo/async-function": "off",
        "effecttsgo/global-json": "off",
        "effecttsgo/node-builtin-import": "off",
        "effecttsgo/process-env": "off",
        "effecttsgo/schema-sync": "off",
      },
    },
    // End-to-end tests boot real processes, so they take longer than a unit
    // test's default timeout.
    {
      files: ["packages/sdk/test/Placements.test.ts"],
      rules: { "landmines/no-flake-masking": "off" },
    },
    // Negative type fixtures deliberately construct invalid effects without executing them.
    {
      files: ["**/test/*.types.ts"],
      rules: {
        "effecttsgo/floating-effect": "off",
        "effecttsgo/missing-layer-context": "off",
        "effecttsgo/any-unknown-in-error-context": "off",
      },
    },
  ],
});
