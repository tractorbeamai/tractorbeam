import { defineConfig } from "vitest/config";

// These tests run npm, git and TypeScript as separate processes.
export default defineConfig({ test: { testTimeout: 120_000, hookTimeout: 300_000 } });
