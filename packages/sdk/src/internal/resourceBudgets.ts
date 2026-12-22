import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import type { Charge, EngineStorage } from "./engineStorage.ts";
import type { EngineError } from "./pipelineEngine.ts";
import * as Resource from "./resource.ts";

export type Demand = {
  pipeline: string;
  index: number;
  demands: ReadonlyMap<Budget, Resource.Demand>;
};

type Budget = {
  tables: Resource.Requirement<never>["tables"];
  key: string;
  charges: Effect.Effect<readonly Charge[], EngineError>;
};

// A selection sees a single revision, even when a custom selector suspends.
function snapshot(
  budgets: ReadonlyMap<Budget, readonly Charge[]>,
  active: (row: Charge) => boolean,
  pending: readonly Demand[],
) {
  const readers = new Map<Budget, ReturnType<typeof Resource.snapshot>>();

  for (const [budget, admitted] of budgets) {
    const queued = pending
      .filter(({ demands }) => demands.has(budget))
      .map(({ demands, index }) => ({ demand: demands.get(budget)!.rows[index] }));

    const occupied = admitted.filter(active);
    readers.set(budget, Resource.snapshot(budget.tables, occupied, admitted, queued));
  }

  return (items: Arr.NonEmptyReadonlyArray<Demand>, now: number) =>
    Resource.combine(
      items[0].demands.entries().flatMap(([budget, { plans, rows }]) =>
        readers.get(budget)!(
          plans,
          items.map(({ index }) => ({ demand: rows[index] })),
          now,
        ),
      ),
      now,
    );
}

export const make = Effect.fnUntraced(function* <Id extends string>(
  storage: EngineStorage,
  resources: ReadonlyMap<string, readonly Resource.Requirement<never, Id>[]>,
  active: Effect.Effect<(row: Charge) => boolean, EngineError>,
) {
  let next = 0;

  const requirements = new Map<
    string,
    Map<Budget, Effect.Success<Resource.Requirement<never>["prepare"]>>
  >();

  const budgets = new Map<string, Budget>();

  for (const [tag, declarations] of resources) {
    const checks = new Map<Budget, Effect.Success<Resource.Requirement<never>["prepare"]>>();

    for (const { key, tables, prepare } of declarations) {
      const check = yield* prepare;
      let budget = budgets.get(key);

      if (!budget) {
        budget = { tables, key, charges: storage.charges(key) };
        budgets.set(key, budget);
      }

      if (checks.has(budget)) {
        return yield* Effect.die(`Duplicate resource requirement: ${key}`);
      }

      checks.set(budget, check);
    }

    requirements.set(tag, checks);
  }

  for (const budget of budgets.values()) {
    const charges = yield* budget.charges;

    for (const row of charges) {
      next = Math.max(next, row.grant + 1);
    }
  }

  const prepare = Effect.fnUntraced(function* (tag: string, inputs: readonly unknown[]) {
    const demands = new Map<Budget, Resource.Demand>();

    for (const [budget, prepare] of requirements.get(tag)!) {
      const demand = yield* prepare(inputs);
      demands.set(budget, demand);
    }

    return demands;
  });

  // What starting these inputs costs, by resource.
  const charge = (
    items: Arr.NonEmptyReadonlyArray<Demand>,
    physicalCallId: string,
    grant: number,
    at: number,
  ) => {
    const { pipeline, demands } = items[0];

    return new Map(
      Array.from(demands, ([{ key }, { rows }]): [string, readonly Charge[]] => [
        key,
        items.map(({ index }, member) => ({
          grant,
          member,
          at,
          pipeline,
          physicalCallId,
          demand: rows[index],
        })),
      ]),
    );
  };

  return {
    prepare,
    charge,
    nextGrant: next,
    snapshot: Effect.fnUntraced(function* (pending: readonly Demand[]) {
      const charges = new Map<Budget, readonly Charge[]>();

      for (const budget of budgets.values()) {
        const rows = yield* budget.charges;
        charges.set(budget, rows);
      }

      return snapshot(charges, budgets.size ? yield* active : () => false, pending);
    }),
  };
});
