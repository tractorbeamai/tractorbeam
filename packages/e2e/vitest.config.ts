import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Each test starts the example as Node processes, a slot's among them, and
    // waits for them to exit. A cold CI runner takes seconds to start each one,
    // past Vitest's default of five for the whole test.
    testTimeout: 60_000,
  },
});
