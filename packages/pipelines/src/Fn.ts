import type * as Schema from "effect/Schema";

import type * as Fn from "./internal/fn.ts";

export {
  make,
  attempts,
  profile,
  all,
  type Any,
  type Fn,
  type Handler,
  type Options,
  type Status,
} from "./internal/fn.ts";

export type Implementation<
  N extends string,
  I extends Schema.Top,
  O extends Schema.Top,
  E extends Schema.Top,
  R,
> = Fn.Implementation<N, I, O, E, R>;
