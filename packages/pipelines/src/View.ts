import type * as Schema from "effect/Schema";

import type { Fields, Output, Query } from "./Query.ts";

// Registering a view demands its query even when nobody is reading it.
export interface View<F extends Fields> {
  readonly kind: "view";
  readonly id: string;
  readonly schema: Schema.Struct<F>;
  readonly query: Query<Fields>;
}

export function make<const N extends string, P extends Fields, F extends Fields = P>(
  name: N,
  output: Output<P, F>,
) {
  const schema: Schema.Struct<NoInfer<F>> =
    output.schema === undefined ? output.query.schema : output.schema;

  return { id: name, kind: "view" as const, schema, query: output.query };
}
