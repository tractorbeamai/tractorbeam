// A Vitest setup file. Property tests import `@effect/vitest` as usual; this
// file swaps in its `it.prop` and `it.effect.prop` with versions that replay
// the failures a fuzz run recorded, as regressions.ts describes.
import * as Arbitrary from "effect/Arbitrary";
import { vi } from "vitest";

// Each `pnpm run ci` still tries a few new inputs per property. The nightly
// fuzz job searches far more of them.
Arbitrary.configureGlobal({ check: { runs: 20 } });

vi.mock("@effect/vitest", async (importOriginal) => {
  const { withRegressions } = await import("./internal/regressions.ts");
  return withRegressions(await importOriginal());
});
