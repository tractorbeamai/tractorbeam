import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { physicalCallId } from "../execution/physicalCall.ts";
import { from } from "../query/query.ts";
import { parse, stringify } from "../query/value.ts";
import { quoted } from "./query.ts";
import { type Define, StorageError, write } from "./transaction.ts";
import type { Views } from "./views.ts";

/** The right of an outbound worker to report one physical call. */
export type Lease = {
  readonly token: string;
  readonly pipeline: string;
  readonly physicalCallId: string;
  readonly grant: number;
  readonly expires: number;
  /** The physical call's deadline, if its function has a timeout. */
  readonly limit: number | null;
};

export const chargeTable = (resource: string) => `tb_charges/${resource}`;

const charges = (resource: string, request: Schema.Schema<unknown>) => ({
  kind: "table" as const,
  id: chargeTable(resource),
  schema: Schema.Struct({
    grant: Schema.Int,
    // The input's position in its batch.
    member: Schema.Int,
    pipeline: Schema.String,
    physicalCallId,
    startedAt: Schema.Finite,
    request,
  }),
  key: ["grant", "member"],
});

export type Charges = ReturnType<typeof charges>;
export type Charge = Charges["schema"]["Type"];

/** The leases, reports and charges that every pipeline of an engine shares. */
export const make = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  define: Define,
  views: Views,
  // What a logical call can be charged for each resource.
  demands: ReadonlyMap<string, Schema.Schema<unknown>>,
) {
  yield* define(
    "TABLE",
    "tb_leases",
    `(
  token          TEXT PRIMARY KEY,
  pipeline       TEXT NOT NULL,
  physicalCallId TEXT NOT NULL,
  "grant"        INTEGER NOT NULL,
  expires        REAL NOT NULL,
  "limit"        REAL
)`,
  );

  yield* define(
    "TABLE",
    "tb_reports",
    `(
  token TEXT PRIMARY KEY,
  exit  TEXT NOT NULL
)`,
  );

  const tables = new Map(
    Array.from(demands, ([resource, demand]) => [resource, charges(resource, demand)]),
  );

  for (const table of tables.values()) {
    yield* views.defineTable(table);

    // Fails if the resource's request schema changed.
    yield* views.listRows(
      from(table)
        .select(({ request }) => ({ request }))
        .distinct(),
    );
  }

  return {
    /** What starts have spent on each resource, for its policies to query. */
    charges: tables as ReadonlyMap<string, Charges>,

    /** A worker's right to report. */
    getLease: Effect.fnUntraced(function* (token: string) {
      const [found] = yield* sql<Lease>`SELECT * FROM tb_leases WHERE token = ${token}`;
      return found;
    }, StorageError.refail),

    /** Gives a worker that right. */
    createLease: ({ token, pipeline, physicalCallId, grant, expires, limit }: Lease) =>
      write(sql`
        INSERT INTO tb_leases (token, pipeline, physicalCallId, "grant", expires, "limit")
        VALUES (${token}, ${pipeline}, ${physicalCallId}, ${grant}, ${expires}, ${limit})`),

    /** Renews it. */
    updateLeaseExpiry: (token: string, expires: number) =>
      write(sql`UPDATE tb_leases SET expires = ${expires} WHERE token = ${token}`),

    /** Ends it. */
    deleteLease: (token: string) => write(sql`DELETE FROM tb_leases WHERE token = ${token}`),

    /** The leases that ended by now. */
    listExpiredLeases: (now: number) =>
      StorageError.refail(sql<Lease>`SELECT * FROM tb_leases WHERE expires <= ${now}`),

    /** When the next lease ends. */
    getNextLeaseExpiry: Effect.map(
      StorageError.refail(sql<{ at: number | null }>`SELECT min(expires) AS at FROM tb_leases`),
      ([found]) => found!.at ?? undefined,
    ),

    /** The physical calls that a worker may still report for pipelines not open yet. */
    listUnopenedLeases: (opened: readonly string[]) =>
      StorageError.refail(
        sql<Pick<Lease, "physicalCallId">>`
          SELECT physicalCallId FROM tb_leases
          WHERE pipeline NOT IN (SELECT value FROM json_each(${stringify(opened)}))`,
      ),

    /** What a worker already reported, to recognize a repeat. */
    getReport: Effect.fnUntraced(function* (token: string) {
      const [found] = yield* sql<{ exit: string }>`
        SELECT exit FROM tb_reports WHERE token = ${token}`;

      return found && { exit: parse(found.exit) as Schema.Json };
    }, StorageError.refail),

    /** Records an accepted report. */
    createReport: (token: string, exit: Schema.Json) =>
      write(sql`INSERT INTO tb_reports (token, exit) VALUES (${token}, ${stringify(exit)})`),

    /** Records what a start spends on one resource. */
    createCharges: (resource: string, rows: readonly Charge[]) =>
      views.createRows(tables.get(resource)!, rows),

    /** The highest grant number on record. */
    getLastGrant: Effect.gen(function* () {
      let last = -1;

      for (const table of ["tb_leases", ...Array.from(tables.values(), ({ id }) => id)]) {
        const [found] = yield* sql<{ grant: number | null }>`
          SELECT max("grant") AS "grant" FROM ${sql.literal(quoted(table))}`;

        last = Math.max(last, found!.grant ?? -1);
      }

      return last;
    }).pipe(StorageError.refail),
  };
});
