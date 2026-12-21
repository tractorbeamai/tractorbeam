import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { Change } from "./localPipelineEngine.ts";
import { EngineError } from "./pipelineEngine.ts";
import * as Resource from "./resource.ts";
import { table, type Storage } from "./storage.ts";

const chargeTable = (key: string, demand: Schema.Schema<unknown>) =>
  table(
    `assignments/charges/${key}`,
    Schema.Struct({
      pipeline: Schema.String,
      executionId: Schema.String,
      grant: Schema.Int,
      at: Schema.Finite,
      demand,
    }).pipe(Schema.encodeKeys({ executionId: "physicalCallId" })),
  );

export type Charge = ReturnType<typeof chargeTable>["schema"]["Type"];

export type Demand = {
  pipeline: string;
  index: number;
  demands: ReadonlyMap<Budget, Resource.Demand>;
};

type Budget = {
  tables: Resource.Requirement<never>["tables"];
  table: ReturnType<typeof chargeTable>;
  history: Charge[];
};

// A selection sees a single revision, even when a custom selector suspends.
function snapshot(
  budgets: Iterable<Budget>,
  active: (row: Charge) => boolean,
  pending: readonly Demand[],
) {
  const readers = new Map<Budget, ReturnType<typeof Resource.snapshot>>();

  for (const budget of budgets) {
    const admitted = budget.history.slice();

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
  db: Storage["Service"],
  resources: ReadonlyMap<string, readonly Resource.Requirement<never, Id>[]>,
  active: (row: Charge) => boolean,
) {
  let next = 0;

  const requirements = new Map<
    string,
    Map<Budget, Effect.Success<Resource.Requirement<never>["prepare"]>>
  >();

  const budgets = new Map<string, Budget>();

  for (const [tag, declarations] of resources) {
    const checks = new Map<Budget, Effect.Success<Resource.Requirement<never>["prepare"]>>();

    for (const { key, tables, prepare, schema } of declarations) {
      const check = yield* prepare;
      let budget = budgets.get(key);

      if (!budget) {
        budget = { tables, history: [], table: chargeTable(key, schema) };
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
    const { rows } = yield* db.snapshot(budget.table).pipe(EngineError.refail);
    budget.history = [...rows];

    for (const row of rows) {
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

  function charge(
    items: Arr.NonEmptyReadonlyArray<Demand>,
    executionId: string,
    grant: number,
    at: number,
  ): Change {
    const { pipeline, demands } = items[0];

    const charges = Array.from(demands, ([budget, { rows }]) => ({
      budget,
      rows: items.map(({ index }) => ({
        grant,
        at,
        pipeline,
        executionId,
        demand: rows[index],
      })),
    }));

    return {
      write: Effect.gen(function* () {
        for (const charge of charges) {
          for (const row of charge.rows) {
            yield* charge.budget.table.insert(row);
          }
        }
      }),
      install: Effect.sync(() => {
        for (const charge of charges) {
          charge.budget.history.push(...charge.rows);
        }
      }),
    };
  }

  return {
    prepare,
    charge,
    nextGrant: next,
    snapshot: (pending: readonly Demand[]) => snapshot(budgets.values(), active, pending),
  };
});
