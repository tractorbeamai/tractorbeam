import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as Assignments from "./assignments.ts";
import * as History from "./history.ts";
import { definer, type Transaction, transactions } from "./transaction.ts";
import { type Table, make as makeViews } from "./views.ts";

const make = Effect.fnUntraced(function* (preview: boolean) {
  const sql = yield* SqlClient.SqlClient;
  const define = definer(sql, preview);
  const transact = yield* transactions(sql, define);
  const views = yield* makeViews(sql, define);
  const { defineTable, defineView, listRows, watchRows, createRows, observe } = views;

  return {
    defineTable,
    defineView,
    listRows,
    watchRows,
    createRows,
    transaction: <A, E>(body: Effect.Effect<A, E, Transaction>) => observe(transact(body)),
    /** The operations on what every pipeline of an engine shares. */
    openAssignments: (demands: ReadonlyMap<string, Schema.Schema<unknown>>) =>
      Assignments.make(sql, define, views, demands),
    /** The operations on one pipeline's inputs, logical and physical calls, and deliveries. */
    openPipeline: (
      pipeline: string,
      tables: readonly Table<any>[],
      resources?: History.ResourceHistory,
    ) =>
      Effect.gen(function* () {
        for (const table of tables) {
          yield* defineTable(table);
        }

        return yield* History.make(sql, define, views, pipeline, resources);
      }),
  };
});

/**
 * Everything the local engine keeps, in SQLite. Reads work anywhere. Writes need a
 * `Transaction`, which only `transaction` provides.
 */
export class Storage extends Context.Service<Storage, Effect.Success<ReturnType<typeof make>>>()(
  "@tractorbeam/pipelines/internal/storage/storage",
) {}

export const layer = Layer.effect(Storage, make(false));

/** Reads a file without creating anything in it. What it lacks reads as empty. */
export const preview = make(true);
