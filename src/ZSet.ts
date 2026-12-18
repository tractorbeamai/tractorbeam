import * as Schema from "effect/Schema";

import { encode } from "./internal/value.ts";

// Match #3355's wire representation. An update carries both weights in one logical batch.
export type ZSet<A> = readonly (readonly [row: A, weight: bigint])[];

function schema<S extends Schema.Top>(row: S) {
  return Schema.Array(Schema.Tuple([Schema.toType(row), Schema.BigInt]));
}

function consolidate<A>(rows: ZSet<A>): ZSet<A> {
  const weights = new Map<string, [A, bigint]>();

  for (const [row, weight] of rows) {
    const key = encode(row);
    weights.set(key, [row, (weights.get(key)?.[1] ?? 0n) + weight]);
  }

  return [...weights.values()].filter(([, n]) => n !== 0n);
}

function difference<A>(next: ZSet<A>, previous: ZSet<A>): ZSet<A> {
  return consolidate([...next, ...previous.map(([row, n]) => [row, -n] as const)]);
}

export const ZSet = { schema, consolidate, difference };
