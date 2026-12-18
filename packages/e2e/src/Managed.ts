import * as Effect from "effect/Effect";

import { host } from "./Host.ts";
import { slot } from "./Slot.ts";

await Effect.runPromise(host(slot));
