import type { Fields, Output, Mode } from "./Query.ts";

export function make<const N extends string, P extends Fields, F extends Fields = P>(
  name: N,
  output: Output<P, F> & { query: { mode?: Mode } },
) {
  const schema = output.schema ?? output.query.schema;
  return { id: name, kind: "view" as const, schema, query: output.query };
}
