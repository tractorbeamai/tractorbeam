import type * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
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
  or,
  type Query,
  sum,
  when,
  view,
  relation,
} from "../query/query.ts";
import * as Pipeline from "../registration/pipeline.ts";
import * as PipelinePlan from "../registration/plan.ts";
import type { Requirement } from "../scheduling/resource.ts";
import * as Worker from "../worker/worker.ts";

type Definition = { readonly id: string } & Required<Pipeline.Members>;

type Preview = Effect.Success<ReturnType<typeof preview>>;
type Calls = PipelinePlan.History["logicalCalls"];

const having = <R extends string>(test: Expression<boolean, R>) =>
  count(when(test, 1).otherwise(null));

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
  const demanded = relation("uses", schema, { schema, first: uses.map(({ view }) => view) });

  const recorded = view(
    "recorded",
    from(calls)
      .semiJoin(demanded, (call, use) => eq(call.memoKey, use.key))
      .aggregate(({ status }) => ({
        total: count(),
        answered: having(eq(status._tag, "Succeeded")),
        unsuccessful: having(or(eq(status._tag, "Failed"), eq(status._tag, "Indeterminate"))),
      })),
  );

  const missing = view(
    "missing",
    from(demanded)
      .antiJoin(calls, (use, call) => eq(use.key, call.memoKey))
      .select(({ input }) => ({ input })),
  );

  const [found] = yield* db.rows(recorded);
  const { total, answered, unsuccessful } = found!;

  return {
    counts: { answered, unsuccessful, pending: total - answered - unsuccessful },
    missing: yield* db.rows(missing),
  };
});

const Amount = Schema.Struct({ field: Schema.String, value: Schema.Finite });

// The total of the numbers that these inputs demand in each field. A field can hold other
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

  const amounts = relation("amounts", Amount, { schema: Amount, values });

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
  const { order, histories, views, tables } = planned;

  if (query) {
    const reason = PipelinePlan.invalid(planned, query);

    if (reason !== undefined) {
      return yield* EngineError.make({ cause: reason });
    }
  }

  const targets = query ? planned.current(query) : order;
  const read = new Set(targets.map(({ view }) => view));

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
          if (!db.tables.has(planned.logicalCalls.id) && (!query || demanded.has(name))) {
            changes.push({ kind: "New call history", name });
          }
        }

        for (const [name, { view }] of views) {
          if (read.has(view) && !(yield* db.hasSnapshot(view.id))) {
            changes.push({ kind: "No snapshot for this view definition", name });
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
              demand: yield* estimate(db, resource, missing),
            });
          }
        }

        return { pipeline: pipeline.id, changes, functions: work, resources };
      }),
    )
    .pipe(Effect.provideService(SqlClient.BeginTransaction, "BEGIN"), EngineError.refail);
});

function numeric(ast: SchemaAST.AST): boolean {
  return (
    SchemaAST.isNumber(ast) ||
    (SchemaAST.isUnion(ast) && ast.types.every((t) => SchemaAST.isNull(t) || numeric(t)))
  );
}

/** Inspect stored outcomes without activating workers or recovering interrupted calls. */
export const inspect = Effect.fn("LocalPipelineEngine.inspect")(function* (pipeline: Definition) {
  const sql = yield* SqlClient.SqlClient;

  const resources = new Map<string, readonly Requirement<never>[]>();

  for (const fn of pipeline.functions) {
    const layer = "definition" in fn ? fn : fn.Live;

    if (layer) {
      resources.set(layer.definition.id, layer[Worker.Resources]);
    }
  }

  const { histories, tables, consumption } = yield* Effect.fromResult(
    PipelinePlan.make(Pipeline.plan(pipeline.id, pipeline), resources),
  );

  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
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

        for (const [resource, rows] of consumption) {
          for (const [field, schema] of Object.entries(rows.schema.fields.amount.fields)) {
            if (!numeric(schema.ast)) {
              continue;
            }

            const [result] = yield* db.rows(
              from(rows).aggregate(({ amount }) => {
                const value = amount[field] as Expression<number | null, string>;
                return { reports: count(), measured: count(value), total: sum(value) };
              }),
            );

            totals.push({ resource, field, ...result! });
          }
        }

        return { pipeline: pipeline.id, functions, consumption: totals };
      }),
    )
    .pipe(Effect.provideService(SqlClient.BeginTransaction, "BEGIN"), EngineError.refail);
});
