import { encode } from "@tractorbeam/sdk/internal/value";
import type { Change } from "@tractorbeam/sdk/Query";

// Match #3355's wire representation. An update carries both weights in one logical batch.
export type ZSet<A> = readonly (readonly [row: A, weight: bigint])[];

// Expand only at the observation boundary. Internal operators can keep counts.
function changes<A>(delta: ZSet<A>): Change<A>[] {
  const result: Change<A>[] = [];

  for (const [row, weight] of consolidate(delta)) {
    const _tag = weight > 0n ? "Insert" : "Remove";

    for (let n = weight < 0n ? -weight : weight; n > 0n; n--) {
      result.push({ _tag, row });
    }
  }

  return result;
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

export const ZSet = { changes, consolidate, difference };
