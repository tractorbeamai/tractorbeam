import { defineConfig } from "vitest/config";

export default defineConfig({
  // Workspace symlinks point back to the checkout. Exercise Stryker's copy instead.
  resolve: {
    alias: {
      "@tractorbeam/pipelines": `${import.meta.dirname}/packages/pipelines/src`,
    },
  },
  test: {
    setupFiles: ["./packages/pipelines/test/support/setup.ts"],
    // Every mutant faces the same generated inputs, so a rerun gives the same score.
    env: { FUZZ_SEED: "mutation" },
    include: ["packages/pipelines/test/**/*.test.ts"],
    // Child processes can't see the mutation Vitest activates in its worker.
    exclude: ["**/Placements.test.ts"],
  },
});
