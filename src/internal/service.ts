import * as Context from "effect/Context";

// Each declaration gets a distinct service identity even when two share a client or row type.
export function named<A>() {
  return <K extends string, N extends string>(kind: K, name: N) =>
    Context.Service<`${K}/${N}`, A>(`${kind}/${name}`);
}
