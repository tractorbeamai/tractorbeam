import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EngineError } from "./pipelineEngine.ts";
import * as Resource from "./resource.ts";
import { type DatabaseError, table, Transaction, type Storage } from "./storage.ts";

const chargeTable = (key: string, demand: Schema.Schema<unknown>) =>
  table(
    `assignments/charges/${key}`,
    Schema.Struct({
      pipeline: Schema.String,
      physicalCallId: Schema.String,
      grant: Schema.Int,
      at: Schema.Finite,
      demand,
    }),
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
  db: Storage["Service"],
  resources: ReadonlyMap<string, readonly Resource.Requirement<never, Id>[]>,
  active: Effect.Effect<(row: Charge) => boolean, DatabaseError>,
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
        budget = { tables, table: chargeTable(key, schema) };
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
    const charges = yield* db.rows(budget.table).pipe(EngineError.refail);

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

  const charge = Effect.fnUntraced(function* (
    items: Arr.NonEmptyReadonlyArray<Demand>,
    physicalCallId: string,
    grant: number,
    at: number,
  ) {
    const tx = yield* Transaction;
    const { pipeline, demands } = items[0];

    for (const [{ table }, { rows }] of demands) {
      const charges = yield* tx.rows(table);

      yield* tx.replace(table, [
        ...charges,
        ...items.map(({ index }) => ({ grant, at, pipeline, physicalCallId, demand: rows[index] })),
      ]);
    }
  });

  return {
    prepare,
    charge,
    nextGrant: next,
    snapshot: Effect.fnUntraced(function* (pending: readonly Demand[]) {
      const charges = new Map<Budget, readonly Charge[]>();

      for (const budget of budgets.values()) {
        const rows = yield* db.rows(budget.table);
        charges.set(budget, rows);
      }

      return snapshot(charges, budgets.size ? yield* active : () => false, pending);
    }),
  };
});
