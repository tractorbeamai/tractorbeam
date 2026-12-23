import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type Database, relation, type Relation, sourcesOf, view } from "../database/database.ts";
import { EngineError } from "../engineError.ts";
import type { Assignments, Charge, Ledger } from "../local/assignments.ts";
import { eq, type Fields, from, type Query } from "../query.ts";
import * as Resource from "../resource.ts";

export type Demand = {
  pipeline: string;
  demands: ReadonlyMap<Budget, Resource.Demand>;
};

type Budget = {
  tables: Resource.Requirement<never>["tables"];
  key: string;
};

type Holders = Relation<{ id: typeof Schema.String }>;

// One policy's decision about a candidate, over the charges recorded so far.
// `active` names the physical calls that hold a slot.
const decide = Effect.fnUntraced(function* (
  db: Database["Service"],
  charges: Ledger,
  tables: Budget["tables"],
  policy: Query<Fields>,
  { active, pending, candidate, now }: Resource.Observation & { readonly active: Holders },
) {
  const Input = Schema.Struct({ demand: charges.schema.fields.demand });
  const Clock = Schema.Struct({ now: Schema.Finite });
  const admitted = from(charges).select(({ grant, at, demand }) => ({ grant, at, demand }));

  const held = from(charges)
    .semiJoin(active, (charge, holder) => eq(charge.physicalCallId, holder.id))
    .select(({ grant, at, demand }) => ({ grant, at, demand }));

  const inputs = (id: string, demands: readonly unknown[]) =>
    relation(id, Input, { schema: Input, values: demands.map((demand) => ({ demand })) });

  const sources = sourcesOf(
    relation(tables.admitted.id, admitted.schema, admitted),
    relation(tables.active.id, held.schema, view("active", held, { sources: sourcesOf(active) })),
    inputs(tables.pending.id, pending),
    inputs(tables.candidate.id, candidate),
    relation(tables.clock.id, Clock, { schema: Clock, values: [{ now }] }),
  );

  const rows = yield* db.rows(view("policy", policy, { sources }));

  return yield* Effect.try({
    try: () => Resource.decision(rows),
    catch: (cause) => EngineError.make({ cause }),
  });
}, EngineError.refail);

export const make = Effect.fnUntraced(function* <Id extends string>(
  db: Database["Service"],
  { ledgers }: Assignments,
  resources: ReadonlyMap<string, readonly Resource.Requirement<never, Id>[]>,
  // The physical calls that hold a slot now.
  active: () => Holders,
) {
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

  const prepare = Effect.fnUntraced(function* (tag: string, input: unknown) {
    const demands = new Map<Budget, Resource.Demand>();

    for (const [budget, prepare] of requirements.get(tag)!) {
      const demand = yield* prepare(input);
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
      Array.from(demands.keys(), (budget): [string, readonly Charge[]] => [
        budget.key,
        items.map(({ demands }, member) => ({
          grant,
          member,
          at,
          pipeline,
          physicalCallId,
          demand: demands.get(budget)!.row,
        })),
      ]),
    );
  };

  // Weighs batches against the charges recorded so far. A selection that outlives a
  // change to them is discarded, so every decision that counts sees one revision.
  const weigh = Effect.fnUntraced(function* (
    pending: readonly Demand[],
    items: Arr.NonEmptyReadonlyArray<Demand>,
    now: number,
  ) {
    const decisions: Resource.Decision[] = [];

    for (const [budget, { plans }] of items[0].demands) {
      const observation = {
        active: active(),
        now,
        candidate: items.map(({ demands }) => demands.get(budget)!.row),
        pending: pending.flatMap(({ demands }) => {
          const demand = demands.get(budget);
          return demand ? [demand.row] : [];
        }),
      };

      for (const plan of plans) {
        const charges = ledgers.get(budget.key)!;
        const decision = yield* decide(db, charges, budget.tables, plan, observation);
        decisions.push(decision);
      }
    }

    return Resource.combine(decisions, now);
  });

  return { prepare, charge, weigh };
});
