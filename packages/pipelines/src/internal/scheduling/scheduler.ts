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
import { type Charge, type Charges, physicalCallTable } from "../storage/assignments.ts";
import type { Storage } from "../storage/storage.ts";
import type { AnyRpc } from "../worker/protocol.ts";
import * as Worker from "../worker/worker.ts";
import type { Rows } from "./policy.ts";
import * as Resource from "./resource.ts";

export type Item = Demand & { rpc: AnyRpc; attempt: PhysicalCall.Attempt };
type Batch = Arr.NonEmptyReadonlyArray<Item>;

const compareScores = Order.Array(Order.Number);

// Pack adjacent inputs only. The queue is finite, so flush a partial batch immediately.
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
  demands: ReadonlyMap<Resource.Declared, Resource.Demand>;
};

// One policy's decision about a batch, over the charges recorded so far.
const decide = Effect.fnUntraced(function* (
  { listRows }: Pick<Storage["Service"], "listRows">,
  charges: Charges,
  tables: Resource.Declared["tables"],
  policy: Query<Fields>,
  { queued, batch, now }: Resource.Observation,
) {
  const Input = Schema.Struct({ request: charges.schema.fields.request });
  const Clock = Schema.Struct({ now: Schema.Finite });

  const { sequence, physicalCallId, startedAt } = physicalCallTable.schema.fields;

  const started = (
    calls: Query<{
      sequence: typeof sequence;
      physicalCallId: typeof physicalCallId;
      startedAt: typeof startedAt;
    }>,
  ) =>
    from(charges)
      .join(calls, (charge, call) => eq(charge.physicalCallId, call.physicalCallId))
      .groupBy(({ right: call }) => ({
        sequence: call.sequence,
        physicalCallId: call.physicalCallId,
        startedAt: call.startedAt,
      }))
      .aggregate(({ left: { request } }) => ({
        members: arrayAgg(
          expression(Input, { op: "object", keys: ["request"], args: [operand(request)] }),
        ),
      }));

  const physicalCalls = started(
    from(physicalCallTable).select((call) => ({
      sequence: call.sequence,
      physicalCallId: call.physicalCallId,
      startedAt: call.startedAt,
    })),
  );

  const running = started(
    from(physicalCallTable)
      .where((call) => eq(call.status, "Running"))
      .select((call) => ({
        sequence: call.sequence,
        physicalCallId: call.physicalCallId,
        startedAt: call.startedAt,
      })),
  );

  const inputs = (requests: readonly unknown[]) => ({
    schema: Input,
    values: requests.map((request) => ({ request })),
  });

  const observed: Rows = {
    physicalCalls,
    running,
    queued: inputs(queued),
    batch: inputs(batch),
    clock: { schema: Clock, values: [{ now }] },
  };

  const sources = new Map<string, Source>(
    Object.entries(observed).map(([name, rows]) => [tables[name as keyof Rows].id, rows]),
  );

  const rows = yield* listRows(view("policy", policy, { sources }));

  return yield* Effect.try({
    try: () => Resource.decision(rows),
    catch: (cause) => EngineError.invalid(cause),
  });
}, EngineError.refail);

export const resourceBudgets = Effect.fnUntraced(function* <Id extends string>(
  storage: Pick<Storage["Service"], "listRows">,
  charges: ReadonlyMap<string, Charges>,
  bindings: ReadonlyMap<string, Worker.Binding<unknown, Id>>,
) {
  type Check = Effect.Success<Resource.Requirement<never>["prepare"]>;
  const requirements = new Map<string, Map<Resource.Declared, Check>>();

  for (const [tag, { [Worker.Resources]: declarations }] of bindings) {
    const checks = new Map<Resource.Declared, Check>();

    for (const { resource, prepare } of declarations) {
      const check = yield* prepare;

      if (checks.has(resource)) {
        return yield* Effect.die(`Duplicate resource requirement: ${resource.key}`);
      }

      checks.set(resource, check);
    }

    requirements.set(tag, checks);
  }

  const prepare = Effect.fnUntraced(function* (tag: string, input: unknown) {
    const demands = new Map<Resource.Declared, Resource.Demand>();

    for (const [resource, prepare] of requirements.get(tag)!) {
      const demand = yield* prepare(input);
      demands.set(resource, demand);
    }

    return demands;
  });

  // What starting these inputs costs, by resource.
  const charge = (items: Arr.NonEmptyReadonlyArray<Demand>, physicalCallId: string) =>
    new Map(
      Array.from(items[0].demands.keys(), (resource): [string, readonly Charge[]] => [
        resource.key,
        items.map(({ demands }, member) => ({
          physicalCallId,
          member,
          request: demands.get(resource)!.row,
        })),
      ]),
    );

  // Weighs batches against the charges recorded so far. A selection that outlives a
  // change to them is discarded, so every decision that counts sees one revision.
  const weigh = Effect.fnUntraced(function* (
    pending: readonly Demand[],
    items: Arr.NonEmptyReadonlyArray<Demand>,
    now: number,
  ) {
    const decisions: Resource.Decision[] = [];

    for (const [resource, { plans }] of items[0].demands) {
      const observation = {
        now,
        batch: items.map(({ demands }) => demands.get(resource)!.row),
        queued: pending.flatMap(({ demands }) => {
          const demand = demands.get(resource);
          return demand ? [demand.row] : [];
        }),
      };

      for (const plan of plans) {
        const spent = charges.get(resource.key)!;
        const decision = yield* decide(storage, spent, resource.tables, plan, observation);
        decisions.push(decision);
      }
    }

    return Resource.combine(decisions, now);
  }, EngineError.refail);

  return { prepare, charge, weigh };
});
