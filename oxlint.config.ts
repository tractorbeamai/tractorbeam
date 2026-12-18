import { core, effect, options, stylistic, vitest } from "@tractorbeam/oxlint-config";
import { defineConfig } from "oxlint";
export default defineConfig({
  extends: [core, stylistic, vitest, effect()],
  options,
  plugins: [],
  overrides: [
    // This package keeps tests in tests/ rather than the preset's singular test/.
    { files: ["tests/*.ts"], rules: { "landmines/test-file-names": "off" } },
    // Each it.effect is a runtime entry point that provides the layers under test.
    { files: ["tests/*.test.ts"], rules: { "effecttsgo/strict-effect-provide": "off" } },
    // Negative type fixtures deliberately construct invalid effects without executing them.
    {
      files: ["tests/*.types.ts"],
      rules: {
        "effecttsgo/floating-effect": "off",
        "effecttsgo/missing-layer-context": "off",
        "effecttsgo/any-unknown-in-error-context": "off",
      },
    },
  ],
});
