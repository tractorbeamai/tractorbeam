import { core, effect, options, stylistic, vitest } from "@tractorbeam/oxlint-config";
import { defineConfig } from "oxlint";
export default defineConfig({
  extends: [core, stylistic, vitest, effect()],
  options,
  plugins: [],
  overrides: [
    // Each it.effect is a runtime entry point that provides the layers under test.
    { files: ["**/test/*.test.ts"], rules: { "effecttsgo/strict-effect-provide": "off" } },
    // Vitest registers tests synchronously while it collects a file, so the
    // property setup reads its regression files and settings with Node's APIs
    // there instead of through an Effect runtime. It runs test bodies, whose
    // errors it can't name, and `vi.mock` takes an async factory.
    {
      files: ["packages/testing/src/*.ts"],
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
    { files: ["packages/e2e/**"], rules: { "landmines/no-flake-masking": "off" } },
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
