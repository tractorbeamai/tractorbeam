import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { physicalCallId } from "../execution/physicalCall.ts";
import { from } from "../query/query.ts";
import { parse, stringify } from "../query/value.ts";
import { type Define, StorageError, write } from "./transaction.ts";
import type { Views } from "./views.ts";

/** The right of an outbound worker to report one physical call. */
export type Lease = {
  readonly token: string;
  readonly pipeline: string;
  readonly physicalCallId: string;
  readonly expires: number;
  /** The physical call's deadline, if its function has a timeout. */
  readonly limit: number | null;
};

/** Every physical call, in the order that the engine admitted them. */
export const physicalCallTable = {
  kind: "table" as const,
  id: "tb_physicalCalls",
  schema: Schema.Struct({
    sequence: Schema.Int,
    physicalCallId,
    pipeline: Schema.String,
    functionId: Schema.String,
    startedAt: Schema.Finite,
    status: Schema.Literals(["Running", "Completed", "Rejected", "Indeterminate"]),
  }),
};

/** What each member of a physical call asked of one resource. */
export const charges = (resource: string, request: Schema.Schema<unknown>) => ({
  kind: "table" as const,
  id: `tb_charges/${resource}`,
  schema: Schema.Struct({
    physicalCallId,
    // The input's position in its batch.
    member: Schema.Int,
    request,
  }),
  key: ["physicalCallId", "member"],
});

export type Charges = ReturnType<typeof charges>;
export type Charge = Charges["schema"]["Type"];

/** The physical calls, leases, reports and charges that every pipeline of an engine shares. */
export const make = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  define: Define,
  views: Views,
  // What a logical call can be charged for each resource.
  demands: ReadonlyMap<string, Schema.Schema<unknown>>,
) {
  // A physical call holds its resources while it's `Running`.
  const defined = yield* define(
    "TABLE",
    physicalCallTable.id,
    `(
  sequence       INTEGER PRIMARY KEY,
  physicalCallId TEXT NOT NULL UNIQUE,
  pipeline       TEXT NOT NULL,
  functionId     TEXT NOT NULL,
  startedAt      REAL NOT NULL,
  status         TEXT NOT NULL,
  reason         TEXT,
  completedAt    REAL
)`,
  );

  yield* define(
    "INDEX",
    "tb_physicalCallsByFunction",
    `ON ${physicalCallTable.id} (pipeline, functionId)`,
  );

  yield* define(
    "INDEX",
    "tb_runningPhysicalCalls",
    `ON ${physicalCallTable.id} (physicalCallId) WHERE status = 'Running'`,
  );

  views.defineRelation(physicalCallTable.id, physicalCallTable.schema, defined);

  yield* define(
    "TABLE",
    "tb_leases",
    `(
  token          TEXT PRIMARY KEY,
  physicalCallId TEXT NOT NULL UNIQUE,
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
      const [found] = yield* sql<Lease>`
        SELECT l.*, p.pipeline FROM tb_leases AS l
        JOIN tb_physicalCalls AS p ON p.physicalCallId = l.physicalCallId
        WHERE l.token = ${token}`;

      return found;
    }, StorageError.refail),

    /** Gives a worker that right. */
    createLease: ({ token, physicalCallId, expires, limit }: Omit<Lease, "pipeline">) =>
      write(sql`
        INSERT INTO tb_leases (token, physicalCallId, expires, "limit")
        VALUES (${token}, ${physicalCallId}, ${expires}, ${limit})`),

    /** Renews it. */
    updateLeaseExpiry: (token: string, expires: number) =>
      write(sql`UPDATE tb_leases SET expires = ${expires} WHERE token = ${token}`),

    /** Ends it. */
    deleteLease: (token: string) => write(sql`DELETE FROM tb_leases WHERE token = ${token}`),

    /** The leases that ended by now. */
    listExpiredLeases: (now: number) =>
      StorageError.refail(
        sql<Lease>`
          SELECT l.*, p.pipeline FROM tb_leases AS l
          JOIN tb_physicalCalls AS p ON p.physicalCallId = l.physicalCallId
          WHERE l.expires <= ${now}`,
      ),

    /** When the next lease ends. */
    getNextLeaseExpiry: Effect.map(
      StorageError.refail(sql<{ at: number | null }>`SELECT min(expires) AS at FROM tb_leases`),
      ([found]) => found!.at ?? undefined,
    ),

    /** Gives up on a physical call. Its pipeline settles its members when it opens. */
    abandonPhysicalCall: (physicalCallId: string) =>
      write(
        sql`
          UPDATE tb_physicalCalls SET status = 'Indeterminate'
          WHERE physicalCallId = ${physicalCallId}`,
        physicalCallTable.id,
      ),

    /**
     * Gives up on every running physical call without a lease. Only the engine that started
     * one can report it, so call this before starting any.
     */
    abandonPhysicalCalls: write(
      sql`
        UPDATE tb_physicalCalls SET status = 'Indeterminate'
        WHERE status = 'Running' AND physicalCallId NOT IN (SELECT physicalCallId FROM tb_leases)`,
      physicalCallTable.id,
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
  };
});
