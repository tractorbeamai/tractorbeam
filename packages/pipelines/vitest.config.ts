import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./test/support/setup.ts"],
    // Turbo runs other CPU-heavy checks alongside the SQLite tests.
    maxWorkers: "50%",
  },
});
