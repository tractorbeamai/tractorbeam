import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";

import { EngineError } from "../engine.ts";
import type * as PhysicalCall from "../execution/physicalCall.ts";
import { Requirements } from "../fn.ts";
import {
  arrayAgg,
  eq,
  expression,
  type Fields,
  from,
  operand,
  type Query,
  type Source,
  view,
} from "../query/query.ts";
import { project } from "../query/value.ts";
import type { Charge, Charges } from "../storage/assignments.ts";
import type { Storage } from "../storage/storage.ts";
import type { StorageError } from "../storage/transaction.ts";
import type { Procedure } from "../worker/protocol.ts";
import * as Resource from "./resource.ts";

export type Item = Demand & { rpc: Procedure; attempt: PhysicalCall.Attempt };
type Batch = Arr.NonEmptyReadonlyArray<Item>;

const compareScores = Order.Array(Order.Number);

// Pack adjacent attempts only. The queue is finite, so flush a partial batch immediately.
function batchAt(pending: readonly Item[], index: number) {
  const first = pending[index]!;
  const selected: [Item, ...Item[]] = [first];
  const { batch } = Context.get(first.rpc.annotations, Requirements);

  if (!batch) {
    return selected;
  }

  const key = batch.key && project(first.attempt.input, batch.key);

  while (selected.length < batch.maxSize) {
    const next = pending[index + selected.length];

    if (
      !next ||
      first.pipeline !== next.pipeline ||
      first.rpc !== next.rpc ||
      (batch.key && !Equal.equals(key, project(next.attempt.input, batch.key)))
    ) {
      break;
    }

    selected.push(next);
  }

  return selected;
}

export const fifo = Effect.fnUntraced(function* (
  pending: readonly Item[],
  weigh: (batch: Batch) => Effect.Effect<Resource.Evaluation, EngineError>,
) {
  let best: Batch | undefined;
  let high: readonly number[] | undefined;

  for (let i = 0; i < pending.length;) {
    const selected = batchAt(pending, i);
    let evaluation = yield* weigh(selected);

    while (evaluation.status === "impossible" && selected.length > 1) {
      selected.length = Math.floor(selected.length / 2);
      evaluation = yield* weigh(selected);
    }

    if (
      evaluation.status === "ready" &&
      (!high || compareScores(evaluation.scores ?? [], high) > 0)
    ) {
      high = evaluation.scores ?? [];
      best = selected;
    }

    i += selected.length;
  }

  return best;
});

export type Demand = {
  pipeline: string;
  demands: ReadonlyMap<Budget, Resource.Demand>;
};

type Budget = {
  tables: Resource.Requirement<never>["tables"];
  key: string;
};

// One policy's decision about a batch, over the charges recorded so far.
const decide = Effect.fnUntraced(function* (
  { listRows }: Pick<Storage["Service"], "listRows">,
  charges: Charges,
  tables: Budget["tables"],
  policy: Query<Fields>,
  { holders, queued, batch, now }: Resource.Observation & { readonly holders: readonly string[] },
) {
  const Input = Schema.Struct({ request: charges.schema.fields.request });
  const Clock = Schema.Struct({ now: Schema.Finite });
  const Id = Schema.Struct({ id: Schema.String });

  const orderedCalls = from(charges)
    .groupBy(({ grant, physicalCallId, startedAt }) => ({ grant, physicalCallId, startedAt }))
    .aggregate(({ request }) => ({
      attempts: arrayAgg(
        expression(Input, { op: "object", keys: ["request"], args: [operand(request)] }),
      ),
    }));

  const physicalCalls = from(orderedCalls).select(({ physicalCallId, startedAt, attempts }) => ({
    physicalCallId,
    startedAt,
    attempts,
  }));

  const running = from(physicalCalls)
    .whereExists(
      { id: "holders", schema: Id, values: holders.map((id) => ({ id })) },
      (call, holder) => eq(call.physicalCallId, holder.id),
    )
    .select((call) => call);

  const inputs = (requests: readonly unknown[]) => ({
    schema: Input,
    values: requests.map((request) => ({ request })),
  });

  const sources = new Map<string, Source>([
    [tables.orderedCalls.id, orderedCalls],
    [tables.physicalCalls.id, physicalCalls],
    [tables.running.id, view("running", running)],
    [tables.queued.id, inputs(queued)],
    [tables.batch.id, inputs(batch)],
    [tables.clock.id, { schema: Clock, values: [{ now }] }],
  ]);

  const rows = yield* listRows(view("policy", policy, { sources }));

  return yield* Effect.try({
    try: () => Resource.decision(rows),
    catch: (cause) => EngineError.make({ cause }),
  });
}, EngineError.refail);

export const resourceBudgets = Effect.fnUntraced(function* <Id extends string>(
  storage: Pick<Storage["Service"], "listRows">,
  charges: ReadonlyMap<string, Charges>,
  resources: ReadonlyMap<string, readonly Resource.Requirement<never, Id>[]>,
  // The physical calls that hold a slot now.
  listHolders: Effect.Effect<readonly string[], StorageError>,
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
    startedAt: number,
  ) => {
    const { pipeline, demands } = items[0];

    return new Map(
      Array.from(demands.keys(), (budget): [string, readonly Charge[]] => [
        budget.key,
        items.map(({ demands }, member) => ({
          grant,
          member,
          startedAt,
          pipeline,
          physicalCallId,
          request: demands.get(budget)!.row,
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
    const holders = items[0].demands.size ? yield* listHolders : [];

    for (const [budget, { plans }] of items[0].demands) {
      const observation = {
        holders,
        now,
        batch: items.map(({ demands }) => demands.get(budget)!.row),
        queued: pending.flatMap(({ demands }) => {
          const demand = demands.get(budget);
          return demand ? [demand.row] : [];
        }),
      };

      for (const plan of plans) {
        const spent = charges.get(budget.key)!;
        const decision = yield* decide(storage, spent, budget.tables, plan, observation);
        decisions.push(decision);
      }
    }

    return Resource.combine(decisions, now);
  }, EngineError.refail);

  return { prepare, charge, weigh };
});
