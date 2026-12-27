import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Rec from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import * as LogicalCall from "../execution/logicalCall.ts";
import * as PhysicalCall from "../execution/physicalCall.ts";
import type { View } from "../query/query.ts";
import { parse, stringify } from "../query/value.ts";
import { chargeTable } from "./assignments.ts";
import { quoted } from "./query.ts";
import { type Define, StorageError, write } from "./transaction.ts";
import type { Views } from "./views.ts";

/** One use of a function by a query. Equal keys share a logical call. */
export type Use = { readonly key: string; readonly input: unknown };

type NewLogicalCall = {
  readonly logicalCallId: string;
  readonly memoKey: string;
  readonly functionId: string;
  readonly input: Schema.Json;
};

type NewRequest = { readonly memoKey: string; readonly input: Schema.Json };

/** How one attempt of a physical call ended, with its answer or declared failure. */
export type Ended = LogicalCall.Settled & { readonly result?: Schema.Json };

type RequestResult = NonNullable<PhysicalCall.Attempt["results"]>[number];

/** The columns of an inbox's table that hold each row's key and insert position. */
export type InputKeys = { readonly id: string; readonly key: string; readonly position: string };

const system = (kind: string, pipeline: string) =>
  `tb_${kind}/${pipeline.replaceAll("%", "%25").replaceAll("/", "%2F")}`;

/** What queries can read of a pipeline's history. */
export const relations = (pipeline: string) => ({
  logicalCalls: {
    kind: "table" as const,
    id: system("logicalCallHistory", pipeline),
    schema: LogicalCall.Stored,
  },
  physicalCalls: {
    kind: "table" as const,
    id: system("physicalCallHistory", pipeline),
    schema: PhysicalCall.Stored,
  },
  // Each logical call with a final outcome, under the key that a view looks up.
  answers: {
    kind: "table" as const,
    id: system("answers", pipeline),
    schema: Schema.Struct({
      functionId: Schema.String,
      key: Schema.String,
      succeeded: Schema.Boolean,
      value: Schema.Json,
    }),
  },
  requests: {
    kind: "table" as const,
    id: system("requests", pipeline),
    schema: LogicalCall.Dependency,
  },
});

/** The columns that the engine needs to decide what follows from a logical call. */
export type LogicalCallRow = {
  readonly functionId: string;
  readonly logicalCallId: string;
  readonly attempt: number;
  readonly since: number | null;
};

export type Ready = Omit<LogicalCallRow, "since"> & {
  readonly readyAt: number;
  readonly status: "Queued" | "Retrying" | "Suspended";
  readonly input: unknown;
  readonly trace: typeof PhysicalCall.ParentSpan.Type | undefined;
};

type RunningRow = {
  readonly physicalCallId: string;
  readonly functionId: string;
  readonly authorizedAt: string;
  readonly attempts: string;
};

const decodeAttempts = PhysicalCall.executionFields.attempts.pipe(
  Schema.fromJsonString,
  Schema.decodeEffect,
);

const running = Effect.fnUntraced(function* (row: RunningRow) {
  const physicalCall: PhysicalCall.Running = {
    functionId: row.functionId,
    physicalCallId: row.physicalCallId,
    authorizedAt: DateTime.makeUnsafe(row.authorizedAt),
    attempts: yield* decodeAttempts(row.attempts),
  };

  return physicalCall;
}, StorageError.refail);

export type ResourceHistory = ReadonlyMap<
  string,
  {
    physicalCalls: { id: string; schema: Schema.Schema<unknown> };
    observations: { id: string };
  }
>;

/** The tables, views and operations behind one pipeline's logical and physical calls. */
export const make = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  define: Define,
  views: Views,
  pipeline: string,
  resources: ResourceHistory = new Map(),
) {
  const names = {
    functions: system("functions", pipeline),
    logicalCalls: system("logicalCalls", pipeline),
    logicalCallsByFunction: system("logicalCallsByFunction", pipeline),
    physicalCalls: system("physicalCalls", pipeline),
    attempts: system("attempts", pipeline),
    attemptsByLogicalCall: system("attemptsByLogicalCall", pipeline),
    runningAttempts: system("runningAttempts", pipeline),
    successes: system("successes", pipeline),
    requests: system("requests", pipeline),
    requestsByParent: system("requestsByParent", pipeline),
    requestsByChild: system("requestsByChild", pipeline),
    logicalCallStatus: system("logicalCallStatus", pipeline),
    unansweredLogicalCalls: system("unansweredLogicalCalls", pipeline),
    unfinishedLogicalCalls: system("unfinishedLogicalCalls", pipeline),
    logicalCallWaits: system("logicalCallWaits", pipeline),
    runningPhysicalCalls: system("runningPhysicalCalls", pipeline),
  };

  const history = relations(pipeline);
  const q = (name: keyof typeof names) => quoted(names[name]);

  yield* define(
    "TABLE",
    names.functions,
    `(
  functionId TEXT PRIMARY KEY,
  outbox     INTEGER NOT NULL
)`,
  );

  // Every logical call to a function and every delivery to an outbox. The engine stops one
  // that it can't dispatch until the pipeline reopens.
  yield* define(
    "TABLE",
    names.logicalCalls,
    `(
  sequence      INTEGER PRIMARY KEY,
  logicalCallId TEXT NOT NULL UNIQUE,
  memoKey       TEXT NOT NULL UNIQUE,
  functionId    TEXT NOT NULL,
  input         TEXT NOT NULL,
  since         INTEGER,
  readyAt       REAL NOT NULL,
  stopReason    TEXT,
  trace         TEXT
)`,
  );

  yield* define(
    "INDEX",
    names.logicalCallsByFunction,
    `ON ${q("logicalCalls")} (functionId, sequence)`,
  );

  yield* define(
    "TABLE",
    names.physicalCalls,
    `(
  physicalCallId TEXT PRIMARY KEY,
  authorizedAt   TEXT NOT NULL,
  completedAt    TEXT
)`,
  );

  // One row for each member of a physical call. An attempt that failed or lost its reply is
  // final unless it has a time to retry. A resumed attempt keeps its number.
  yield* define(
    "TABLE",
    names.attempts,
    `(
  sequence       INTEGER PRIMARY KEY,
  physicalCallId TEXT NOT NULL,
  member         INTEGER NOT NULL,
  logicalCallId  TEXT NOT NULL,
  attempt        INTEGER NOT NULL,
  status         TEXT NOT NULL,
  result         TEXT,
  retryAt        REAL,
  UNIQUE (physicalCallId, member)
)`,
  );

  yield* define(
    "INDEX",
    names.attemptsByLogicalCall,
    `ON ${q("attempts")} (logicalCallId, sequence)`,
  );

  yield* define(
    "INDEX",
    names.runningAttempts,
    `ON ${q("attempts")} (physicalCallId) WHERE status = 'Running'`,
  );

  yield* define(
    "INDEX",
    names.successes,
    `ON ${q("attempts")} (logicalCallId) WHERE status = 'Succeeded'`,
  );

  // The children that suspended logical calls asked for, in order. Different inputs can share
  // a child, so each row keeps its own.
  yield* define(
    "TABLE",
    names.requests,
    `(
  sequence            INTEGER PRIMARY KEY,
  parentLogicalCallId TEXT NOT NULL,
  physicalCallId      TEXT NOT NULL,
  childLogicalCallId  TEXT NOT NULL,
  input               TEXT NOT NULL
)`,
  );

  yield* define(
    "INDEX",
    names.requestsByParent,
    `ON ${q("requests")} (parentLogicalCallId, physicalCallId)`,
  );

  yield* define("INDEX", names.requestsByChild, `ON ${q("requests")} (childLogicalCallId)`);

  // A logical call has the status of its last attempt, unless it has none, waits to retry
  // or can't be dispatched.
  yield* define(
    "VIEW",
    names.logicalCallStatus,
    `AS
SELECT
  l.sequence, l.logicalCallId, l.memoKey, l.functionId, l.input, l.since, l.trace, l.stopReason,
  coalesce(a.retryAt, l.readyAt) AS readyAt,
  coalesce(a.attempt, 0) AS attempt,
  a.physicalCallId, a.status AS attemptStatus, a.result,
  CASE
    WHEN l.stopReason IS NOT NULL THEN 'Stopped'
    WHEN a.retryAt IS NOT NULL THEN 'Retrying'
    ELSE coalesce(a.status, 'Queued')
  END AS status
FROM ${q("logicalCalls")} AS l
LEFT JOIN ${q("attempts")} AS a ON a.sequence = (
  SELECT max(sequence) FROM ${q("attempts")} WHERE logicalCallId = l.logicalCallId
)`,
  );

  yield* define(
    "VIEW",
    names.unansweredLogicalCalls,
    `AS
SELECT logicalCallId FROM ${q("logicalCalls")}
EXCEPT
SELECT logicalCallId FROM ${q("attempts")} WHERE status = 'Succeeded'`,
  );

  // The logical calls without an outcome. The unary plus keeps SQLite from reading every
  // logical call of each function first.
  yield* define(
    "VIEW",
    names.unfinishedLogicalCalls,
    `AS
SELECT *
FROM ${q("logicalCallStatus")}
WHERE logicalCallId IN (SELECT logicalCallId FROM ${q("unansweredLogicalCalls")})
  AND status NOT IN ('Succeeded', 'Failed', 'Indeterminate')
  AND +functionId IN (SELECT functionId FROM ${q("functions")})`,
  );

  // The children that each suspended logical call last asked for. Earlier results are
  // replayed but must not wake the parent again.
  yield* define(
    "VIEW",
    names.logicalCallWaits,
    `AS
SELECT r.parentLogicalCallId, r.childLogicalCallId
FROM ${q("unfinishedLogicalCalls")} AS u
JOIN ${q("requests")} AS r
  ON r.parentLogicalCallId = u.logicalCallId AND r.physicalCallId = u.physicalCallId
WHERE u.status = 'Suspended'`,
  );

  // Every member of a physical call is an attempt at a logical call to the same function.
  yield* define(
    "VIEW",
    names.runningPhysicalCalls,
    `AS
SELECT p.physicalCallId, l.functionId, p.authorizedAt, json_group_array(
  json_object('logicalCallId', a.logicalCallId, 'attempt', a.attempt) ORDER BY a.member
) AS attempts
FROM ${q("attempts")} AS a
JOIN ${q("physicalCalls")} AS p ON p.physicalCallId = a.physicalCallId
JOIN ${q("logicalCalls")} AS l ON l.logicalCallId = a.logicalCallId
WHERE a.status = 'Running' AND l.functionId IN (SELECT functionId FROM ${q("functions")})
GROUP BY a.physicalCallId`,
  );

  // The two histories as queries read them, with each value as canonical JSON.
  yield* define(
    "VIEW",
    history.physicalCalls.id,
    `AS
SELECT l.functionId, p.physicalCallId, p.authorizedAt,
  '{"_tag":"' || CASE
    WHEN p.completedAt IS NOT NULL THEN 'Completed'
    WHEN first.status = 'Running' THEN 'Running'
    ELSE 'Indeterminate'
  END || '"}' AS status,
  CASE WHEN p.completedAt IS NULL THEN '{"_tag":"None"}'
    ELSE '{"_tag":"Some","value":"' || p.completedAt || '"}' END AS completedAt,
  (
    SELECT '[' || group_concat(
      '{"attempt":' || a.attempt || ',"logicalCallId":"' || a.logicalCallId || '","result":'
      || CASE a.status
        WHEN 'Succeeded' THEN '{"_tag":"Some","value":{"_tag":"Success","success":' || coalesce(a.result, 'null') || '}}'
        WHEN 'Failed' THEN '{"_tag":"Some","value":{"_tag":"Failure","failure":' || a.result || '}}'
        ELSE '{"_tag":"None"}'
      END || '}', ',' ORDER BY a.member) || ']'
    FROM ${q("attempts")} AS a WHERE a.physicalCallId = p.physicalCallId
  ) AS attempts
FROM ${q("physicalCalls")} AS p
JOIN ${q("attempts")} AS first ON first.physicalCallId = p.physicalCallId AND first.member = 0
JOIN ${q("logicalCalls")} AS l ON l.logicalCallId = first.logicalCallId`,
  );

  yield* define(
    "VIEW",
    history.answers.id,
    `AS
SELECT l.functionId, l.memoKey AS key, a.status = 'Succeeded' AS succeeded,
  coalesce(a.result, 'null') AS value
FROM ${q("logicalCalls")} AS l
JOIN ${q("attempts")} AS a ON a.logicalCallId = l.logicalCallId
WHERE a.status IN ('Succeeded', 'Failed', 'Indeterminate') AND a.retryAt IS NULL
  AND l.stopReason IS NULL`,
  );

  // Only a delivery shows why it is retrying. Created last, so a file that has it has
  // everything above.
  const recorded = yield* define(
    "VIEW",
    history.logicalCalls.id,
    `AS
SELECT s.functionId, s.logicalCallId, s.memoKey, s.input, s.attempt,
  '{"_tag":"' || s.status || '"' || coalesce(CASE s.status
    WHEN 'Succeeded' THEN ',"value":' || s.result
    WHEN 'Failed' THEN ',"error":' || s.result
    WHEN 'Stopped' THEN ',"reason":' || s.stopReason
    WHEN 'Retrying' THEN (
      SELECT ',"error":' || coalesce(s.result, '"No acknowledgement"')
      FROM ${q("functions")} WHERE functionId = s.functionId AND outbox
    )
  END, '') || '}' AS status
FROM ${q("logicalCallStatus")} AS s`,
  );

  for (const { id, schema } of Object.values(history)) {
    views.defineRelation(id, schema, recorded);
  }

  // A batch has one request per member but any number of observations. Aggregate
  // the two independently, including starts for which no worker ever replied.
  const resourceCalls: string[] = [];

  for (const [name, { physicalCalls, observations }] of resources) {
    const charges = quoted(chargeTable(`@tractorbeam/pipelines/Resource/${name}`));

    const exists = yield* define(
      "VIEW",
      physicalCalls.id,
      `AS
SELECT p.physicalCallId, p.functionId, p.authorizedAt AS startedAt, p.status,
  '[' || group_concat(
    '{"attempt":' || a.attempt || ',"logicalCallId":"' || a.logicalCallId || '","request":' || c.request || '}',
    ',' ORDER BY c.member) || ']' AS attempts,
  (SELECT '[' || coalesce(group_concat(u.amount, ',' ORDER BY u.sequence), '') || ']'
   FROM ${quoted(observations.id)} AS u WHERE u.physicalCallId = p.physicalCallId) AS usage
FROM ${charges} AS c
JOIN ${q("attempts")} AS a ON a.physicalCallId = c.physicalCallId AND a.member = c.member
JOIN ${quoted(history.physicalCalls.id)} AS p ON p.physicalCallId = c.physicalCallId
WHERE c.pipeline = '${pipeline.replaceAll("'", "''")}'
GROUP BY p.physicalCallId`,
    );

    views.defineRelation(physicalCalls.id, physicalCalls.schema, exists);
    resourceCalls.push(physicalCalls.id);
  }

  // `sql(name)` would split a name at its dots.
  const {
    functions,
    logicalCalls,
    physicalCalls,
    attempts,
    requests,
    logicalCallStatus,
    unansweredLogicalCalls,
    unfinishedLogicalCalls,
    logicalCallWaits,
    runningPhysicalCalls,
  } = Rec.map(names, (name) => sql.literal(quoted(name)));

  const ids = (rows: readonly { readonly logicalCallId: string }[]) =>
    rows.map(({ logicalCallId }) => logicalCallId);

  // The relations that show how a logical call ended.
  const outcome = [
    history.answers.id,
    history.logicalCalls.id,
    history.physicalCalls.id,
    ...resourceCalls,
  ];

  return {
    /** Whether the file already holds this pipeline's history. */
    recorded,

    // ---- Creating logical calls and deliveries ----

    /** The uses that have no logical call yet. This anti-join drives computation. */
    listMissingLogicalCalls: Effect.fnUntraced(function* <A extends Use>(uses: View<A>) {
      const rows = yield* views.listCells(uses);

      const found = yield* sql<{ row: string }>`
        SELECT u.value AS row
        FROM json_each(${rows}) AS u
        WHERE NOT EXISTS (SELECT 1 FROM ${logicalCalls} WHERE memoKey = u.value ->> 0)
        ORDER BY u.key`.pipe(StorageError.refail);

      return yield* views.decodeCells(
        uses,
        found.map(({ row }) => row),
      );
    }),

    /**
     * Records logical calls or deliveries, in order. A key that already has a logical call
     * keeps it, and moves it to this position if that is earlier. Returns the ones that it
     * created or moved.
     */
    createLogicalCalls: Effect.fnUntraced(function* (
      created: readonly NewLogicalCall[],
      since: number | undefined,
      readyAt: number,
      trace: typeof PhysicalCall.ParentSpan.Type | undefined,
    ) {
      const rows = yield* views.toJson(created);

      const changed = yield* write(
        sql<Pick<LogicalCallRow, "logicalCallId">>`
          INSERT INTO ${logicalCalls}
            (logicalCallId, memoKey, functionId, input, since, readyAt, trace)
          SELECT value ->> 'logicalCallId', value ->> 'memoKey', value ->> 'functionId',
            value -> 'input', ${since ?? null}, ${readyAt}, ${trace ? stringify(trace) : null}
          FROM json_each(${rows})
          WHERE true
          ORDER BY key
          ON CONFLICT (memoKey) DO UPDATE SET since = excluded.since
          WHERE excluded.since < coalesce(since, 9e999)
          RETURNING logicalCallId`,
        history.logicalCalls.id,
      );

      return ids(changed);
    }),

    /** Links a suspended logical call to the children it asked for, in order. */
    createRequests: Effect.fnUntraced(function* (
      parentLogicalCallId: string,
      physicalCallId: string,
      requested: readonly NewRequest[],
    ) {
      const rows = yield* views.toJson(requested);

      yield* write(
        sql`
          INSERT INTO ${requests}
            (parentLogicalCallId, physicalCallId, childLogicalCallId, input)
          SELECT ${parentLogicalCallId}, ${physicalCallId}, l.logicalCallId, r.value -> 'input'
          FROM json_each(${rows}) AS r
          CROSS JOIN ${logicalCalls} AS l ON l.memoKey = r.value ->> 'memoKey'
          ORDER BY r.key`,
        history.requests.id,
      );
    }),

    /** Whether a logical call's requests lead back to it. */
    checkCycle: Effect.fnUntraced(function* (parent: string) {
      const [found] = yield* sql<{ cycle: number }>`
        WITH RECURSIVE reached (id) AS (
          SELECT childLogicalCallId FROM ${requests} WHERE parentLogicalCallId = ${parent}
          UNION
          SELECT r.childLogicalCallId
          FROM reached
          CROSS JOIN ${unfinishedLogicalCalls} AS u ON u.logicalCallId = reached.id
          CROSS JOIN ${requests} AS r ON r.parentLogicalCallId = reached.id
        )
        SELECT EXISTS (SELECT 1 FROM reached WHERE id = ${parent}) AS cycle`;

      return found!.cycle === 1;
    }, StorageError.refail),

    /**
     * How an outbox's current rows differ from everything recorded for delivery. `copies`
     * is negative for a row to remove.
     */
    listUndeliveredChanges: Effect.fnUntraced(function* (
      outbox: string,
      rows: readonly Schema.Json[],
    ) {
      const current = yield* views.toJson(rows);

      const found = yield* sql<{ row: string; copies: number }>`
        WITH change (row, copies) AS (
          SELECT value, 1 FROM json_each(${current})
          UNION ALL
          SELECT e.value -> '$.row', iif(e.value ->> '$._tag' = 'Insert', -1, 1)
          FROM ${logicalCalls} AS l, json_each(l.input, '$.changes') AS e
          WHERE l.functionId = ${outbox}
        )
        SELECT row, sum(copies) AS copies
        FROM change
        GROUP BY row
        HAVING sum(copies) <> 0
        ORDER BY copies`;

      return found.map(({ row, copies }) => ({ row: parse(row), copies }));
    }, StorageError.refail),

    /** The suspended logical calls that wait, directly or not, on one whose result is lost. */
    listAbandonedLogicalCalls: StorageError.refail(
      sql<LogicalCallRow>`
        WITH RECURSIVE
        waiting AS MATERIALIZED (SELECT * FROM ${logicalCallWaits}),
        lost (id) AS (
          SELECT w.parentLogicalCallId
          FROM waiting AS w
          JOIN ${logicalCallStatus} AS s ON s.logicalCallId = w.childLogicalCallId
          WHERE s.status = 'Indeterminate'
          UNION
          SELECT w.parentLogicalCallId
          FROM lost JOIN waiting AS w ON w.childLogicalCallId = lost.id
        )
        SELECT functionId, logicalCallId, attempt, since
        FROM ${unfinishedLogicalCalls}
        WHERE logicalCallId IN (SELECT id FROM lost)`,
    ),

    // ---- Running physical calls ----

    /**
     * The queued logical calls that nothing needs any more. An outbox delivers in order, so it
     * needs only its oldest unacknowledged delivery, even one with no attempts left.
     */
    listIdleLogicalCalls: Effect.fnUntraced(function* (uses: readonly View<Use>[]) {
      const lists = yield* Effect.forEach(uses, views.listCells, { concurrency: 1 });
      // Join the arrays as text, so no row is parsed here.
      const rows = `[${lists.flatMap((list) => list.slice(1, -1) || []).join()}]`;

      const found = yield* sql<Pick<LogicalCallRow, "logicalCallId">>`
        SELECT u.logicalCallId
        FROM ${unfinishedLogicalCalls} AS u
        WHERE u.status = 'Queued'
          AND NOT EXISTS (
            SELECT 1
            FROM ${requests} AS r
            JOIN ${unfinishedLogicalCalls} AS parent ON parent.logicalCallId = r.parentLogicalCallId
            WHERE r.childLogicalCallId = u.logicalCallId
          )
          AND (u.functionId, u.sequence) NOT IN (
            SELECT l.functionId, min(l.sequence)
            FROM ${unansweredLogicalCalls} AS n
            JOIN ${logicalCalls} AS l ON l.logicalCallId = n.logicalCallId
            JOIN ${functions} AS f ON f.functionId = l.functionId
            WHERE f.outbox
            GROUP BY l.functionId
          )
          AND u.memoKey NOT IN (
            SELECT value ->> 0 FROM json_each(${rows})
          )`.pipe(StorageError.refail);

      return ids(found);
    }),

    /** The attempts that can start now, in order. A suspended one keeps its number. */
    listReadyAttempts: Effect.fnUntraced(function* (idle: readonly string[], now: number) {
      const found = yield* sql<Omit<Ready, "input" | "trace"> & { input: string; trace: string }>`
        WITH startable AS (
          SELECT u.*, min(u.sequence) OVER (PARTITION BY u.functionId) AS first
          FROM ${unfinishedLogicalCalls} AS u
          WHERE u.logicalCallId NOT IN (SELECT value FROM json_each(${stringify(idle)}))
            AND (
              u.status IN ('Queued', 'Retrying')
              OR u.status = 'Suspended' AND EXISTS (
                SELECT 1 FROM ${logicalCallWaits} AS w
                WHERE w.parentLogicalCallId = u.logicalCallId
                  AND NOT EXISTS (
                    SELECT 1 FROM ${unfinishedLogicalCalls}
                    WHERE logicalCallId = w.childLogicalCallId
                  )
              )
            )
        )
        SELECT functionId, logicalCallId, readyAt, status, input, trace,
          iif(status = 'Suspended', attempt, attempt + 1) AS attempt
        FROM startable
        WHERE readyAt <= ${now}
        ORDER BY readyAt, first, sequence`;

      return found.map((row): Ready => ({
        ...row,
        input: parse(row.input),
        trace: row.trace === null ? undefined : (parse(row.trace) as Ready["trace"]),
      }));
    }, StorageError.refail),

    /**
     * When the next attempt comes due. It counts logical calls that nothing needs, since looking
     * for work too early is harmless.
     */
    getNextDueTime: Effect.fnUntraced(function* (now: number) {
      const [found] = yield* sql<{ at: number | null }>`
        SELECT min(readyAt) AS at FROM ${unfinishedLogicalCalls} WHERE readyAt > ${now}`;

      return found!.at ?? undefined;
    }, StorageError.refail),

    /** These logical calls, in this order. */
    listLogicalCallsById: (logicalCallIds: readonly string[]) =>
      StorageError.refail(
        sql<LogicalCallRow>`
          SELECT s.functionId, s.logicalCallId, s.attempt, s.since
          FROM json_each(${stringify(logicalCallIds)}) AS i
          CROSS JOIN ${logicalCallStatus} AS s ON s.logicalCallId = i.value
          ORDER BY i.key`,
      ),

    /** What a resumed logical call's requests returned, once for each distinct request. */
    listRequestResults: Effect.fnUntraced(function* (parent: string) {
      const found = yield* sql<{
        functionId: string;
        input: string;
        status: string;
        result: string | null;
      }>`
        SELECT s.functionId, r.input, s.status, s.result, min(r.sequence) AS sequence
        FROM ${requests} AS r
        JOIN ${logicalCallStatus} AS s ON s.logicalCallId = r.childLogicalCallId
        WHERE r.parentLogicalCallId = ${parent} AND s.status IN ('Succeeded', 'Failed')
        GROUP BY s.functionId, r.input, s.status, s.result
        ORDER BY sequence`;

      return found.map(({ functionId, input, status, result }): RequestResult => {
        const value = result === null ? null : (parse(result) as Schema.Json);

        return {
          functionId,
          input: parse(input) as Schema.Json,
          result: status === "Succeeded" ? Result.succeed(value) : Result.fail(value),
        };
      });
    }, StorageError.refail),

    /** Records a start, with an attempt for each logical call in the batch. */
    createPhysicalCall: Effect.fnUntraced(function* ({
      physicalCallId,
      authorizedAt,
      attempts: started,
    }: PhysicalCall.Running) {
      yield* write(sql`
        INSERT INTO ${physicalCalls} (physicalCallId, authorizedAt)
        VALUES (${physicalCallId}, ${DateTime.formatIso(authorizedAt)})`);

      yield* write(
        sql`
          INSERT INTO ${attempts} (physicalCallId, member, logicalCallId, attempt, status)
          SELECT ${physicalCallId}, key, value ->> 'logicalCallId', value ->> 'attempt', 'Running'
          FROM json_each(${stringify(started)})
          ORDER BY key`,
        history.logicalCalls.id,
        history.physicalCalls.id,
        ...resourceCalls,
      );
    }),

    /** The physical call that a worker is reporting on, if it's still running. */
    getRunningPhysicalCall: Effect.fnUntraced(function* (physicalCallId: string) {
      const [found] = yield* sql<RunningRow>`
        SELECT * FROM ${runningPhysicalCalls} WHERE physicalCallId = ${physicalCallId}`;

      return found && (yield* running(found));
    }, StorageError.refail),

    /** The physical calls that hold a slot. */
    listRunningPhysicalCalls: StorageError.refail(
      sql<Pick<RunningRow, "physicalCallId">>`SELECT physicalCallId FROM ${runningPhysicalCalls}`,
    ),

    /**
     * Records how a physical call's attempts ended, in order. One that lost its reply has
     * no completion time.
     */
    updatePhysicalCall: Effect.fnUntraced(function* (
      physicalCallId: string,
      completedAt: number | undefined,
      ended: readonly Ended[],
    ) {
      const at =
        completedAt === undefined ? null : DateTime.formatIso(DateTime.makeUnsafe(completedAt));

      const outcomes = yield* views.toJson(ended);

      yield* write(sql`
        UPDATE ${physicalCalls} SET completedAt = ${at} WHERE physicalCallId = ${physicalCallId}`);

      yield* write(
        sql`
          UPDATE ${attempts} SET
            status = e.value ->> 'status', result = e.value -> 'result',
            retryAt = e.value ->> 'retryAt'
          FROM json_each(${outcomes}) AS e
          WHERE physicalCallId = ${physicalCallId} AND member = e.key`,
        ...outcome,
      );
    }),

    /** Changes how these logical calls' last attempts ended, and when they can retry, if they can. */
    updateLastAttempts: Effect.fnUntraced(function* (
      ended: readonly (LogicalCall.Settled & { readonly logicalCallId: string })[],
    ) {
      yield* write(
        sql`
          UPDATE ${attempts} SET status = e.value ->> 'status', retryAt = e.value ->> 'retryAt'
          FROM json_each(${stringify(ended)}) AS e
          WHERE sequence = (
            SELECT max(a.sequence) FROM ${attempts} AS a
            WHERE a.logicalCallId = e.value ->> 'logicalCallId'
          )`,
        ...outcome,
      );
    }),

    /** Stops these logical calls until the pipeline reopens. */
    setStopReason: (logicalCallIds: readonly string[], reason: string) =>
      write(
        sql`
          UPDATE ${logicalCalls} SET stopReason = ${stringify(reason)}
          WHERE logicalCallId IN (SELECT value FROM json_each(${stringify(logicalCallIds)}))`,
        ...outcome,
      ),

    // ---- Accepting inputs and waiting ----

    /** The highest position among these inboxes' rows. */
    getLastPosition: Effect.fnUntraced(function* (inboxes: Iterable<InputKeys>) {
      let last = 0;

      for (const { id, position } of inboxes) {
        const [inbox, since] = [id, position].map((name) => sql.literal(quoted(name)));

        const [found] = yield* sql<{ position: number | null }>`
          SELECT max(${since!}) AS position FROM ${inbox!}`;

        last = Math.max(last, found!.position ?? 0);
      }

      return last;
    }, StorageError.refail),

    /** The positions of the inserts that first accepted these keys, by each key's place in the list. */
    listInputPositions: Effect.fnUntraced(function* (
      { id, key, position }: InputKeys,
      keys: readonly (string | null)[],
    ) {
      const [inbox, inputKey, since] = [id, key, position].map((name) => sql.literal(quoted(name)));

      return yield* sql<{ place: number; since: number }>`
        SELECT k.key AS place, r.${since!} AS since
        FROM json_each(${stringify(keys)}) AS k
        CROSS JOIN ${inbox!} AS r ON r.${inputKey!} = k.value`;
    }, StorageError.refail),

    /** The logical calls that inserts through a position still wait for. A delivery has no position. */
    listUnfinishedLogicalCallsThrough: (position: number, idle: readonly string[]) =>
      sql<Pick<LogicalCallRow, "logicalCallId">>`
        SELECT logicalCallId
        FROM ${unfinishedLogicalCalls}
        WHERE since <= ${position}
          AND logicalCallId NOT IN (SELECT value FROM json_each(${stringify(idle)}))`.pipe(
        Effect.map(ids),
        StorageError.refail,
      ),

    /** The unfinished logical calls that these uses share. */
    listUnfinishedLogicalCallsByKey: Effect.fnUntraced(function* (
      uses: View<Use>,
      idle: readonly string[],
    ) {
      const rows = yield* views.listCells(uses);

      const found = yield* sql<Pick<LogicalCallRow, "logicalCallId">>`
        SELECT logicalCallId
        FROM ${unfinishedLogicalCalls}
        WHERE +memoKey IN (SELECT value ->> 0 FROM json_each(${rows}))
          AND logicalCallId NOT IN (SELECT value FROM json_each(${stringify(idle)}))`.pipe(
        StorageError.refail,
      );

      return ids(found);
    }),

    /** The uses in a one-off query that still wait for an answer, and their logical calls. */
    listUnansweredUses: Effect.fnUntraced(function* <A extends Use>(uses: View<A>) {
      const rows = yield* views.listCells(uses);

      const found = yield* sql<{ row: string; logicalCallId: string | null }>`
        SELECT u.value AS row, l.logicalCallId
        FROM json_each(${rows}) AS u
        LEFT JOIN ${logicalCalls} AS l ON l.memoKey = u.value ->> 0
        WHERE l.logicalCallId IS NULL
          OR l.logicalCallId IN (SELECT logicalCallId FROM ${unfinishedLogicalCalls})
        ORDER BY u.key`.pipe(StorageError.refail);

      const missing = found.filter(({ logicalCallId }) => logicalCallId === null);

      return {
        pending: found.flatMap(({ logicalCallId }) => logicalCallId ?? []),
        missing: yield* views.decodeCells(
          uses,
          missing.map(({ row }) => row),
        ),
      };
    }),

    /** The stopped logical call that keeps these from finishing, if any. */
    getBlockingStoppedLogicalCall: Effect.fnUntraced(function* (waiting: readonly string[]) {
      const [found] = yield* sql<Pick<LogicalCallRow, "logicalCallId">>`
        WITH RECURSIVE reached (id) AS (
          SELECT value FROM json_each(${stringify(waiting)})
          UNION
          SELECT w.childLogicalCallId
          FROM reached
          CROSS JOIN ${logicalCallWaits} AS w ON w.parentLogicalCallId = reached.id
        )
        SELECT logicalCallId
        FROM ${unfinishedLogicalCalls}
        WHERE status = 'Stopped' AND logicalCallId IN (SELECT id FROM reached)
        ORDER BY sequence
        LIMIT 1`;

      return found?.logicalCallId;
    }, StorageError.refail),

    // ---- Opening a pipeline ----

    /** Records which functions and outboxes the pipeline declares. */
    setFunctions: Effect.fnUntraced(function* (
      declared: readonly { readonly id: string; readonly outbox: boolean }[],
    ) {
      yield* write(sql`DELETE FROM ${functions}`);

      yield* write(
        sql`
        INSERT INTO ${functions} (functionId, outbox)
        SELECT value ->> 'id', value ->> 'outbox' FROM json_each(${stringify(declared)})`,
        history.logicalCalls.id,
      );
    }),

    /**
     * The logical calls that a reopened pipeline takes up again under its current retry
     * policy, and how their last attempt ended.
     */
    listRecoverableLogicalCalls: StorageError.refail(
      sql<LogicalCallRow & { readonly attemptStatus: LogicalCall.Settled["status"] | null }>`
        SELECT functionId, logicalCallId, attempt, since, attemptStatus
        FROM ${unfinishedLogicalCalls}
        WHERE status IN ('Retrying', 'Stopped')`,
    ),

    /** Lets the stopped logical calls go on. */
    deleteStopReasons: write(
      sql`
        UPDATE ${logicalCalls} SET stopReason = NULL
        WHERE stopReason IS NOT NULL AND functionId IN (SELECT functionId FROM ${functions})`,
      ...outcome,
    ),

    /** The physical calls that lost their worker. */
    listInterruptedPhysicalCalls: sql<RunningRow>`
      SELECT * FROM ${runningPhysicalCalls} AS p
      WHERE NOT EXISTS (SELECT 1 FROM tb_leases WHERE physicalCallId = p.physicalCallId)`.pipe(
      Effect.flatMap(Effect.forEach(running, { concurrency: 1 })),
      StorageError.refail,
    ),
  };
});
