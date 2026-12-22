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
};

// Weighs batches against the charges recorded so far. A selection that outlives a
// change to them is discarded, so every decision that counts sees one revision.
const weigh = (storage: EngineStorage, active: readonly string[], pending: readonly Demand[]) =>
  Effect.fnUntraced(function* (items: Arr.NonEmptyReadonlyArray<Demand>, now: number) {
    const decisions: Resource.Decision[] = [];

    for (const [budget, { plans, rows }] of items[0].demands) {
      const observation = {
        active,
        now,
        candidate: items.map(({ index }) => rows[index]),
        pending: pending.flatMap(({ demands, index }) => {
          const demand = demands.get(budget);
          return demand ? [demand.rows[index]] : [];
        }),
      };

      for (const plan of plans) {
        const decision = yield* storage.decide(budget.key, budget.tables, plan, observation);
        decisions.push(decision);
      }
    }

    return Resource.combine(decisions, now);
  });

export const make = Effect.fnUntraced(function* <Id extends string>(
  storage: EngineStorage,
  resources: ReadonlyMap<string, readonly Resource.Requirement<never, Id>[]>,
  active: Effect.Effect<readonly string[], EngineError>,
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
        budget = { tables, key };
        budgets.set(key, budget);
      }

      if (checks.has(budget)) {
        return yield* Effect.die(`Duplicate resource requirement: ${key}`);
      }

      checks.set(budget, check);
    }

    requirements.set(tag, checks);
  }

  for (const key of budgets.keys()) {
    const charges = yield* storage.charges(key);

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
      return weigh(storage, budgets.size ? yield* active : [], pending);
    }),
  };
});
