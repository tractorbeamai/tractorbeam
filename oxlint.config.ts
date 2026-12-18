import { core, effect, options, stylistic, vitest } from "@tractorbeam/oxlint-config";
import { defineConfig } from "oxlint";
export default defineConfig({
  extends: [core, stylistic, vitest, effect()],
  options,
  plugins: [],
  overrides: [
    // Each it.effect is a runtime entry point that provides the layers under test.
    { files: ["**/test/*.test.ts"], rules: { "effecttsgo/strict-effect-provide": "off" } },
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
