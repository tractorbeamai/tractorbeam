import * as Context from "effect/Context";

// Each declaration gets a distinct service identity even when two share a client or row type.
// The type identifier stays short; the runtime key follows the package's path scheme.
export function named<A>() {
  return <K extends string, N extends string>(kind: K, name: N) =>
    Context.Service<`${K}/${N}`, A>(`@tractorbeam/pipelines/${kind}/${name}`);
}
