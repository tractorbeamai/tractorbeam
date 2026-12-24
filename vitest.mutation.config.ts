import { defineConfig } from "vitest/config";

export default defineConfig({
  // Workspace symlinks point back to the checkout. Exercise Stryker's copy instead.
  resolve: {
    alias: {
      "@tractorbeam/pipelines": `${import.meta.dirname}/packages/pipelines/src`,
      "@tractorbeam/testing": `${import.meta.dirname}/packages/testing/src`,
    },
  },
  test: {
    setupFiles: ["./packages/testing/src/setup.ts"],
    include: ["packages/{pipelines,engine-test}/test/*.test.ts"],
    // Child processes can't see the mutation Vitest activates in its worker.
    exclude: ["**/Placements.test.ts"],
  },
});
