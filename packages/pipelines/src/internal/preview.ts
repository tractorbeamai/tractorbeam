import type * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { derive, relation } from "./database/database.ts";
import { preview } from "./database/sqlite/database.ts";
import { EngineError } from "./engineError.ts";
import {
  count,
  eq,
  type Expression,
  type Fields,
  from,
  inputs,
  or,
  type Query,
  sum,
  when,
} from "./query.ts";
import * as Pipeline from "./registration/pipeline.ts";
import * as PipelinePlan from "./registration/pipelinePlan.ts";
import type { Requirement } from "./resource.ts";
import * as Worker from "./worker.ts";

type Definition = { readonly id: string } & Required<Pipeline.Members>;

type Preview = Effect.Success<ReturnType<typeof preview>>;
type Calls = PipelinePlan.History["calls"];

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

  const recorded = derive(
    "recorded",
    from(calls)
      .semiJoin(demanded, (call, use) => eq(call.memoKey, use.key))
      .aggregate(({ status }) => ({
        total: count(),
        answered: having(eq(status._tag, "Succeeded")),
        unsuccessful: having(or(eq(status._tag, "Failed"), eq(status._tag, "Indeterminate"))),
      })),
    demanded,
  );

  const missing = derive(
    "missing",
    from(demanded)
      .antiJoin(calls, (use, call) => eq(use.key, call.memoKey))
      .select(({ input }) => ({ input })),
    demanded,
  );

  const [found] = yield* db.rows(recorded.source);
  const { total, answered, unsuccessful } = found!;

  return {
    counts: { answered, unsuccessful, pending: total - answered - unsuccessful },
    missing: yield* db.rows(missing.source),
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

  const totals = derive(
    "totals",
    from(amounts)
      .groupBy(({ field }) => ({ field }))
      .aggregate(({ value }) => ({ total: sum(value) })),
    amounts,
  );

  const found = yield* db.rows(totals.source);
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
  const planned = yield* Effect.fromResult(PipelinePlan.make(logical));
  const { order, histories, views, tables } = planned;
  const targets = new Set<ReturnType<typeof planned.current>>();

  if (query) {
    const reason = PipelinePlan.invalid(planned, query);

    if (reason !== undefined) {
      return yield* EngineError.make({ cause: reason });
    }

    // Each view before its readers, as evaluating the query would settle them.
    const add = (target: ReturnType<typeof planned.current>) => {
      for (const input of inputs(target.view.query)) {
        const upstream = views.get(input);

        if (upstream && !targets.has(upstream)) {
          add(upstream);
        }
      }

      targets.add(target);
    };

    add(planned.current(query));
  } else {
    for (const target of order) {
      targets.add(target);
    }
  }

  const read = new Set(Array.from(targets, ({ view }) => view));

  const demanded = Map.groupBy(
    [...targets].flatMap(({ levels }) => levels.flat()),
    ({ functionId }) => functionId,
  );

  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const db = yield* preview(tables);
        const work = [];
        const resources = [];
        const changes = [];

        for (const [name, { calls }] of histories) {
          if (!db.tables.has(calls.id) && (!query || demanded.has(name))) {
            changes.push({ kind: "New call history", name });
          }
        }

        for (const [name, { view }] of views) {
          if (read.has(view) && !(yield* db.hasSnapshot(view.id))) {
            changes.push({ kind: "No snapshot for this view definition", name });
          }
        }

        for (const [name, [first, ...rest]] of demanded) {
          const { calls } = histories.get(name)!;
          const { counts, missing } = yield* progress(db, [first!, ...rest], calls);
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

/** Inspect stored outcomes without activating workers or recovering interrupted calls. */
export const inspect = Effect.fn("LocalPipelineEngine.inspect")(function* (pipeline: Definition) {
  const sql = yield* SqlClient.SqlClient;

  const { histories, tables } = yield* Effect.fromResult(
    PipelinePlan.make(Pipeline.plan(pipeline.id, pipeline)),
  );

  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const db = yield* preview(tables);
        const functions = [];

        for (const [name, { calls, physicalCalls }] of histories) {
          const [outcomes] = yield* db.query(
            from(calls).aggregate(({ status }) => ({
              total: count(),
              succeeded: having(eq(status._tag, "Succeeded")),
              failed: having(eq(status._tag, "Failed")),
            })),
          );

          const [starts] = yield* db.query(
            from(physicalCalls).aggregate(() => ({ total: count() })),
          );

          const { total, succeeded, failed } = outcomes!;

          functions.push({
            name,
            calls: total,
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
