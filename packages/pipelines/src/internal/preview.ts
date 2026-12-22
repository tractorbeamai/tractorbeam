import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";

import type { View } from "./database.ts";
import { EngineError } from "./engineError.ts";
import * as Pipeline from "./pipeline.ts";
import { describe } from "./pipelineStorage.ts";
import { from, inputs, type Fields, type Query } from "./query.ts";
import type { Requirement } from "./resource.ts";
import { preview } from "./sqlite/database.ts";
import * as Worker from "./worker.ts";

type Definition = { readonly id: string } & Required<Pipeline.Members>;

const distinctInputs = Effect.fnUntraced(function* (
  db: Effect.Success<ReturnType<typeof preview>>,
  targets: ReadonlySet<View<unknown>>,
) {
  const keys = new Map<string, Map<string, unknown>>();

  for (const target of targets) {
    for (const { functionId } of target.uses) {
      if (!keys.has(functionId)) {
        keys.set(functionId, new Map());
      }
    }

    for (const { functionId, key, input } of yield* db.uses(target)) {
      keys.get(functionId)!.set(key, input);
    }
  }

  return keys;
});

const estimate = Effect.fnUntraced(function* (
  resource: Requirement<never>,
  inputs: Iterable<unknown>,
) {
  const totals = new Map<string, number>();

  for (const input of inputs) {
    const row = yield* resource.project(input);

    if (Predicate.isObject(row)) {
      for (const [field, value] of Object.entries(row)) {
        if (typeof value === "number") {
          totals.set(field, (totals.get(field) ?? 0) + value);
        }
      }
    }
  }

  return Object.fromEntries(totals);
});

function removeRecorded(
  demanded: Map<string, unknown>,
  calls: readonly { key: string; status: string }[],
) {
  const counts = { answered: 0, unsuccessful: 0, pending: 0 };

  for (const { key, status } of calls) {
    if (!demanded.delete(key)) {
      continue;
    }

    if (status === "Succeeded") {
      counts.answered++;
    } else if (status === "Failed" || status === "Indeterminate") {
      counts.unsuccessful++;
    } else {
      counts.pending++;
    }
  }

  return counts;
}

/** Distinct keys visible using only recorded answers. Later calls may depend on missing answers. */
export const plan = Effect.fn("LocalPipelineEngine.plan")(function* (
  pipeline: Definition & Worker.Implemented,
  query?: Query<Fields>,
) {
  const sql = yield* SqlClient.SqlClient;
  const logical = Pipeline.plan(pipeline.id, pipeline);
  const requirements = Worker.from(pipeline)[Worker.Resources];
  const { plans, history, views, finite, tables } = yield* describe(logical);
  const targets = new Set<(typeof plans)[number]["view"]>();

  if (query) {
    const root = yield* finite(query);
    targets.add(root);

    for (const target of targets) {
      for (const input of inputs(target.query)) {
        const upstream = views.get(input);

        if (upstream) {
          targets.add(upstream);
        }
      }
    }
  } else {
    for (const { view } of plans) {
      targets.add(view);
    }
  }

  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const db = yield* preview(tables);
        const keys = yield* distinctInputs(db, targets);
        const work = [];
        const resources = [];
        const changes = [];

        for (const [name, { table }] of history) {
          if (!db.tables.has(table.id) && (!query || keys.has(name))) {
            changes.push({ kind: "New call history", name });
          }
        }

        for (const [name, view] of views) {
          if (targets.has(view) && !(yield* db.hasSnapshot(view.id))) {
            changes.push({ kind: "No snapshot for this view definition", name });
          }
        }

        for (const [name, demanded] of keys) {
          const { table } = history.get(name)!;

          const calls = yield* db.query(
            from(table).select((c) => ({ key: c.memoKey, status: c.status._tag })),
          );

          const recorded = removeRecorded(demanded, calls);
          work.push({ name, ...recorded, required: demanded.size });

          if (!demanded.size) {
            continue;
          }

          for (const resource of requirements.get(name) ?? []) {
            resources.push({
              name: resource.name,
              functionId: name,
              inputs: demanded.size,
              demand: yield* estimate(resource, demanded.values()),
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
  const { history, tables } = yield* describe(Pipeline.plan(pipeline.id, pipeline));
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const db = yield* preview(tables);
        const functions = [];

        for (const [name, { table, physicalCalls }] of history) {
          const calls = yield* db.query(from(table).select((c) => ({ status: c.status._tag })));

          const starts = yield* db.query(
            from(physicalCalls).select((c) => ({ id: c.physicalCallId })),
          );

          const succeeded = calls.filter((c) => c.status === "Succeeded").length;
          const failed = calls.filter((c) => c.status === "Failed").length;

          functions.push({
            name,
            calls: calls.length,
            succeeded,
            failed,
            other: calls.length - succeeded - failed,
            physicalCalls: starts.length,
          });
        }

        return { pipeline: pipeline.id, functions };
      }),
    )
    .pipe(Effect.provideService(SqlClient.BeginTransaction, "BEGIN"), EngineError.refail);
});
