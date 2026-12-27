import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { EngineError } from "../engine.ts";
import { count, type Fields, from, type Query, sum, view } from "../query/query.ts";
import * as Pipeline from "../registration/pipeline.ts";
import * as PipelinePlan from "../registration/plan.ts";
import type { Requirement } from "../scheduling/resource.ts";
import { preview } from "../storage/storage.ts";
import * as Worker from "../worker/worker.ts";

type Definition = { readonly id: string } & Required<Pipeline.Members>;

type Preview = Effect.Success<typeof preview>;
type LogicalCalls = PipelinePlan.History["logicalCalls"];

// How much of what these uses need is on record, and the inputs without a logical call.
const progress = Effect.fnUntraced(function* (
  storage: Preview,
  uses: readonly PipelinePlan.Uses[],
  logicalCalls: LogicalCalls,
) {
  // Different inputs can share a key. Execution creates their logical call from the first one listed.
  const demanded = new Map<string, { readonly input: unknown }>();

  for (const { view } of uses) {
    for (const { key, input } of yield* storage.listRows(view)) {
      if (!demanded.has(key)) {
        demanded.set(key, { input });
      }
    }
  }

  const recorded = yield* storage.listRows(
    from(logicalCalls).select(({ memoKey, status }) => ({ key: memoKey, status: status._tag })),
  );

  const counts = { answered: 0, unsuccessful: 0, pending: 0 };

  for (const { key, status } of recorded) {
    if (!demanded.delete(key)) {
      continue;
    }

    if (status === "Succeeded") {
      counts.answered += 1;
    } else if (status === "Failed" || status === "Indeterminate") {
      counts.unsuccessful += 1;
    } else {
      counts.pending += 1;
    }
  }

  return { counts, missing: [...demanded.values()] };
});

const Amount = Schema.Struct({ field: Schema.String, value: Schema.Finite });

// The total of the numbers that these inputs demand in each field. A field can hold other
// values too, so each value decides whether it counts, whatever the field's schema says.
const estimate = Effect.fnUntraced(function* (
  storage: Preview,
  resource: Requirement<never>,
  missing: readonly { readonly input: unknown }[],
) {
  const values: (typeof Amount.Type)[] = [];

  for (const { input } of missing) {
    const row = yield* resource.project(input);

    for (const [field, value] of Object.entries(row as object)) {
      if (typeof value === "number") {
        values.push({ field, value });
      }
    }
  }

  const amounts = { id: "amounts", schema: Amount, values };

  const totals = view(
    "totals",
    from(amounts)
      .groupBy(({ field }) => ({ field }))
      .aggregate(({ value }) => ({ total: sum(value) })),
  );

  const found = yield* storage.listRows(totals);
  // Every group holds a number, so no total is null.
  return Object.fromEntries(found.map(({ field, total }) => [field, total!]));
});

/** Distinct keys visible using only recorded answers. Later inputs may depend on missing answers. */
export const plan = Effect.fn("LocalPipelineEngine.plan")(function* (
  pipeline: Definition & Worker.Implemented,
  query?: Query<Fields>,
) {
  const sql = yield* SqlClient.SqlClient;
  const logical = Pipeline.plan(pipeline.id, pipeline);
  const requirements = Worker.from(pipeline)[Worker.Resources];
  const planned = yield* Effect.fromResult(PipelinePlan.make(logical));
  const { order, histories } = planned;

  if (query) {
    const reason = PipelinePlan.invalid(planned, query);

    if (reason !== undefined) {
      return yield* EngineError.make({ cause: reason });
    }
  }

  const targets = query ? planned.current(query) : order;

  const demanded = Map.groupBy(
    targets.flatMap(({ levels }) => levels.flat()),
    ({ functionId }) => functionId,
  );

  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const storage = yield* preview;
        const { recorded } = yield* storage.openPipeline(pipeline.id, planned.tables);
        const work = [];
        const resources = [];
        const changes = [];

        for (const name of histories.keys()) {
          if (!recorded && (!query || demanded.has(name))) {
            changes.push({ kind: "New logical call history", name });
          }
        }

        for (const [name, uses] of demanded) {
          const { logicalCalls } = histories.get(name)!;
          const { counts, missing } = yield* progress(storage, uses, logicalCalls);
          work.push({ name, ...counts, required: missing.length });

          if (!missing.length) {
            continue;
          }

          for (const resource of requirements.get(name) ?? []) {
            resources.push({
              name: resource.name,
              functionId: name,
              inputs: missing.length,
              demand: yield* estimate(storage, resource, missing),
            });
          }
        }

        return { pipeline: pipeline.id, changes, functions: work, resources };
      }),
    )
    .pipe(Effect.provideService(SqlClient.BeginTransaction, "BEGIN"), EngineError.refail);
});

/** Inspect stored outcomes without activating workers or recovering interrupted physical calls. */
export const inspect = Effect.fn("LocalPipelineEngine.inspect")(function* (pipeline: Definition) {
  const sql = yield* SqlClient.SqlClient;

  const { histories, tables } = yield* Effect.fromResult(
    PipelinePlan.make(Pipeline.plan(pipeline.id, pipeline)),
  );

  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const storage = yield* preview;
        yield* storage.openPipeline(pipeline.id, tables);
        const functions = [];

        for (const [name, history] of histories) {
          const outcomes = yield* storage.listRows(
            from(history.logicalCalls)
              .groupBy(({ status }) => ({ status: status._tag }))
              .aggregate(() => ({ logicalCalls: count() })),
          );

          const [starts] = yield* storage.listRows(
            from(history.physicalCalls).aggregate(() => ({ total: count() })),
          );

          const total = outcomes.reduce((sum, { logicalCalls }) => sum + logicalCalls, 0);

          const succeeded =
            outcomes.find(({ status }) => status === "Succeeded")?.logicalCalls ?? 0;

          const failed = outcomes.find(({ status }) => status === "Failed")?.logicalCalls ?? 0;

          functions.push({
            name,
            logicalCalls: total,
            succeeded,
            failed,
            other: total - succeeded - failed,
            physicalCalls: starts!.total,
          });
        }

        return { pipeline: pipeline.id, functions };
      }),
    )
    .pipe(Effect.provideService(SqlClient.BeginTransaction, "BEGIN"), EngineError.refail);
});
