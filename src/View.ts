import { type Fields, type Output, Plan, type Mode } from "./Query.ts";

export function make<const N extends string, P extends Fields, F extends Fields = P>(
  name: N,
  output: Output<P, F> & { query: { mode?: Mode } },
) {
  const schema = output.schema ?? output.query[Plan];
  return { id: name, kind: "view" as const, schema, query: output.query };
}
