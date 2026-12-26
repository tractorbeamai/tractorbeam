import type * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { preview } from "../database/sqlite/database.ts";
import { EngineError } from "../engine.ts";
import { summarize } from "../fn.ts";
import {
  count,
  eq,
  type Expression,
  type Fields,
  from,
  type Query,
  sum,
  view,
} from "../query/query.ts";
import * as Pipeline from "../registration/pipeline.ts";
import * as PipelinePlan from "../registration/plan.ts";
import { type Requirement, usageTable } from "../scheduling/resource.ts";
import * as Worker from "../worker/worker.ts";

type Definition = { readonly id: string } & Required<Pipeline.Members>;

type Preview = Effect.Success<ReturnType<typeof preview>>;
type Calls = PipelinePlan.History["logicalCalls"];

// How much of what these uses need is on record, and the calls still to create.
const progress = Effect.fnUntraced(function* (
  db: Preview,
  uses: Arr.NonEmptyReadonlyArray<PipelinePlan.Uses>,
  calls: Calls,
) {
  const schema = uses[0].view.query.schema as Schema.Struct<{
    key: typeof Schema.String;
    input: Schema.Schema<unknown>;
  }>;

  // Different inputs can share a key. Execution creates their call from the first one listed.
  const demanded = { id: "uses", schema, first: uses.map(({ view }) => view) };

  const recorded = view(
    "recorded",
    from(calls)
      .whereExists(demanded, (call, use) => eq(call.memoKey, use.key))
      .groupBy(({ status }) => ({ status: status._tag }))
      .aggregate(() => ({ calls: count() })),
  );

  const missing = view(
    "missing",
    from(demanded)
      .whereNotExists(calls, (use, call) => eq(use.key, call.memoKey))
      .select(({ input }) => ({ input })),
  );

  const counts = { answered: 0, unsuccessful: 0, pending: 0 };

  for (const { status, calls } of yield* db.rows(recorded)) {
    if (status === "Succeeded") {
      counts.answered += calls;
    } else if (status === "Failed" || status === "Indeterminate") {
      counts.unsuccessful += calls;
    } else {
      counts.pending += calls;
    }
  }

  return {
    counts,
    missing: yield* db.rows(missing),
  };
});

const Amount = Schema.Struct({ field: Schema.String, value: Schema.Finite });

// The total of the numbers that these inputs request in each field. A field can hold other
// values too, so each value decides whether it counts, whatever the field's schema says.
const estimate = Effect.fnUntraced(function* (
  db: Preview,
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

  const found = yield* db.rows(totals);
  // Every group holds a number, so no total is null.
  return Object.fromEntries(found.map(({ field, total }) => [field, total!]));
});

/** Distinct keys visible using only recorded answers. Later calls may depend on missing answers. */
export const plan = Effect.fn("LocalPipelineEngine.plan")(function* (
  pipeline: Definition & Worker.Implemented,
  query?: Query<Fields>,
) {
  const sql = yield* SqlClient.SqlClient;
  const logical = Pipeline.plan(pipeline.id, pipeline);
  const requirements = Worker.from(pipeline)[Worker.Resources];
  const planned = yield* Effect.fromResult(PipelinePlan.make(logical, requirements));
  const { order, histories, tables } = planned;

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
        const db = yield* preview(tables);
        const work = [];
        const resources = [];
        const changes = [];

        for (const name of histories.keys()) {
          if (!db.tables.has(planned.calls.id) && (!query || demanded.has(name))) {
            changes.push({ kind: "New call history", name });
          }
        }

        for (const [name, [first, ...rest]] of demanded) {
          const { logicalCalls } = histories.get(name)!;
          const { counts, missing } = yield* progress(db, [first!, ...rest], logicalCalls);
          work.push({ name, ...counts, required: missing.length });

          if (!missing.length) {
            continue;
          }

          for (const resource of requirements.get(name) ?? []) {
            resources.push({
              name: resource.name,
              functionId: name,
              inputs: missing.length,
              request: yield* estimate(db, resource, missing),
            });
          }
        }

        return { pipeline: pipeline.id, changes, functions: work, resources };
      }),
    )
    .pipe(Effect.provideService(SqlClient.BeginTransaction, "BEGIN"), EngineError.refail);
});

/** Inspect stored outcomes without activating workers or recovering interrupted calls. */
export const inspect = Effect.fn("LocalPipelineEngine.inspect")(function* (pipeline: Definition) {
  const sql = yield* SqlClient.SqlClient;

  const resources = new Map<string, readonly PipelinePlan.UsageSource[]>();

  for (const fn of pipeline.functions) {
    const layer = "definition" in fn ? fn : fn.Live;

    if (layer) {
      resources.set(layer.definition.id, layer[Worker.Resources]);
    }
  }

  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const catalog = PipelinePlan.usageCatalog(pipeline.id);
        const stored = yield* preview([catalog]);

        for (const row of yield* stored.rows(from(catalog).select((row) => row))) {
          if (!resources.has(row.functionId)) {
            resources.set(
              row.functionId,
              row.resources.map(({ name, fields }) => {
                const amount = Schema.Struct(
                  Object.fromEntries(fields.map((field) => [field, Schema.NullOr(Schema.Finite)])),
                );

                return { name, usage: usageTable(name, amount) };
              }),
            );
          }
        }

        const { histories, tables, usage } = yield* Effect.fromResult(
          PipelinePlan.make(Pipeline.plan(pipeline.id, pipeline), resources),
        );

        const db = yield* preview(tables);
        const functions = [];

        for (const [name, { logicalCalls, physicalCalls }] of histories) {
          const [profile] = yield* db.rows(
            summarize(
              from(logicalCalls).select(({ status }) => ({ tag: status._tag })),
              physicalCalls,
            ),
          );

          functions.push({ name, ...profile! });
        }

        const totals = [];

        for (const [resource, rows] of usage) {
          for (const field of PipelinePlan.numericFields(rows.schema.fields.amount)) {
            const [result] = yield* db.rows(
              from(rows).aggregate(({ amount }) => {
                const value = amount[field] as Expression<number | null, string>;
                return { records: count(), measured: count(value), total: sum(value) };
              }),
            );

            totals.push({ resource, field, ...result! });
          }
        }

        return { pipeline: pipeline.id, functions, usage: totals };
      }),
    )
    .pipe(Effect.provideService(SqlClient.BeginTransaction, "BEGIN"), EngineError.refail);
});
