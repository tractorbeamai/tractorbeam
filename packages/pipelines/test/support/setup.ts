// A Vitest setup file. Property tests import `@effect/vitest` as usual; this
// file swaps in its `it.prop` and `it.effect.prop` with versions that replay
// the failures a fuzz run recorded, as regressions.ts describes.
import * as Arbitrary from "effect/Arbitrary";
import { vi } from "vitest";

import { maxSize, seed, withRegressions } from "./regressions.ts";

// Outside simulations, CI tries a few new inputs per property. The nightly
// fuzz job searches far more of them. Runs grow from size 0 to `size`, which
// also caps generated collections: at Effect's default of 10, an array
// declared up to 16 long never exceeds 10. Set FUZZ_SEED to repeat a run's inputs.
Arbitrary.configureGlobal({ check: { runs: 20, size: maxSize, seed } });

vi.mock("@effect/vitest", async (importOriginal) => withRegressions(await importOriginal()));
