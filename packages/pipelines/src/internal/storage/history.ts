import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import * as PhysicalCall from "../execution/attempt.ts";
import * as LogicalCall from "../execution/call.ts";
import type { View } from "../query/query.ts";
import { parse, stringify } from "../query/value.ts";
import { quoted } from "./query.ts";
import { type Define, StorageError, write } from "./transaction.ts";
import type { Views } from "./views.ts";

/** One use of a function by a query. Equal calls have equal keys. */
export type Use = { readonly key: string; readonly input: unknown };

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
  // Each call with a final outcome, under the key that a view looks up.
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

/** The columns that the engine needs to decide what happens to a call next. */
export type Call = {
  readonly functionId: string;
  readonly logicalCallId: string;
  readonly attempt: number;
  readonly readyAt: number;
  readonly since: number | null;
};

export type Ready = Omit<Call, "since"> & {
  readonly state: "Queued" | "Retrying" | "Suspended";
  readonly input: unknown;
  readonly trace: typeof PhysicalCall.ParentSpan.Type | undefined;
};

type Running = {
  readonly physicalCallId: string;
  readonly functionId: string;
  readonly authorizedAt: string;
  readonly members: string;
};

const Members = PhysicalCall.executionFields.attempts.pipe(Schema.fromJsonString);
const decodeMembers = Schema.decodeEffect(Members);

const running = Effect.fnUntraced(function* (row: Running) {
  const members = yield* decodeMembers(row.members);

  const call: PhysicalCall.Running = {
    functionId: row.functionId,
    physicalCallId: row.physicalCallId,
    authorizedAt: DateTime.makeUnsafe(row.authorizedAt),
    completedAt: Option.none(),
    status: "running",
    calls: Arr.map(members, (member) => ({ ...member, result: Option.none() })),
  };

  return call;
}, StorageError.refail);

/** The tables, views and operations behind one pipeline's calls and deliveries. */
export const make = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  define: Define,
  views: Views,
  pipeline: string,
) {
  const names = {
    functions: system("functions", pipeline),
    clock: system("clock", pipeline),
    inputReceipts: system("inputReceipts", pipeline),
    calls: system("calls", pipeline),
    callsByFunction: system("callsByFunction", pipeline),
    physicalCalls: system("physicalCalls", pipeline),
    runningCalls: system("runningCalls", pipeline),
    attempts: system("attempts", pipeline),
    attemptsByCall: system("attemptsByCall", pipeline),
    successes: system("successes", pipeline),
    requests: system("requests", pipeline),
    requestsByChild: system("requestsByChild", pipeline),
    decisions: system("decisions", pipeline),
    status: system("status", pipeline),
    unanswered: system("unanswered", pipeline),
    unfinished: system("unfinished", pipeline),
    waits: system("waits", pipeline),
    running: system("running", pipeline),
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

  // Its only row holds the last input position and the next call number.
  yield* define(
    "TABLE",
    names.clock,
    `(
  position     INTEGER NOT NULL,
  nextSequence INTEGER NOT NULL
)`,
  );

  yield* define(
    "TABLE",
    names.inputReceipts,
    `(
  inbox TEXT NOT NULL,
  key   TEXT NOT NULL,
  id    TEXT NOT NULL,
  since INTEGER NOT NULL,
  PRIMARY KEY (inbox, key)
)`,
  );

  // Every call to a function and every delivery to an outbox.
  yield* define(
    "TABLE",
    names.calls,
    `(
  logicalCallId TEXT PRIMARY KEY,
  memoKey       TEXT NOT NULL UNIQUE,
  functionId    TEXT NOT NULL,
  sequence      INTEGER NOT NULL,
  input         TEXT NOT NULL,
  since         INTEGER,
  readyAt       REAL NOT NULL,
  trace         TEXT
)`,
  );

  yield* define("INDEX", names.callsByFunction, `ON ${q("calls")} (functionId, sequence)`);

  yield* define(
    "TABLE",
    names.physicalCalls,
    `(
  physicalCallId TEXT PRIMARY KEY,
  functionId     TEXT NOT NULL,
  status         TEXT NOT NULL,
  authorizedAt   TEXT NOT NULL,
  completedAt    TEXT
)`,
  );

  yield* define(
    "INDEX",
    names.runningCalls,
    `ON ${q("physicalCalls")} (status) WHERE status = 'running'`,
  );

  // One row for each member of a physical call. A suspension or lost reply has no result.
  yield* define(
    "TABLE",
    names.attempts,
    `(
  number         INTEGER PRIMARY KEY,
  physicalCallId TEXT NOT NULL,
  member         INTEGER NOT NULL,
  logicalCallId  TEXT NOT NULL,
  attempt        INTEGER NOT NULL,
  result         TEXT,
  UNIQUE (physicalCallId, member)
)`,
  );

  yield* define("INDEX", names.attemptsByCall, `ON ${q("attempts")} (logicalCallId, number)`);

  yield* define(
    "INDEX",
    names.successes,
    `ON ${q("attempts")} (logicalCallId) WHERE result ->> '$._tag' = 'Success'`,
  );

  // What suspended calls asked for, numbered in order for each parent.
  yield* define(
    "TABLE",
    names.requests,
    `(
  parentLogicalCallId TEXT NOT NULL,
  sequence            INTEGER NOT NULL,
  physicalCallId      TEXT NOT NULL,
  childLogicalCallId  TEXT NOT NULL,
  request             TEXT NOT NULL,
  PRIMARY KEY (parentLogicalCallId, sequence)
)`,
  );

  yield* define("INDEX", names.requestsByChild, `ON ${q("requests")} (childLogicalCallId)`);

  // What the engine chose for a call when nothing else on record implies it: to retry, to
  // stop or to give up. It holds until a later attempt starts.
  yield* define(
    "TABLE",
    names.decisions,
    `(
  logicalCallId TEXT PRIMARY KEY,
  attempt       INTEGER NOT NULL,
  readyAt       REAL NOT NULL,
  status        TEXT NOT NULL
)`,
  );

  // No table holds a status. This derives it from the last attempt and any decision.
  yield* define(
    "VIEW",
    names.status,
    `AS
SELECT
  c.logicalCallId, c.memoKey, c.functionId, c.sequence, c.input, c.since, c.trace,
  coalesce(d.readyAt, c.readyAt) AS readyAt,
  coalesce(a.attempt, 0) AS attempt,
  p.status AS physical,
  a.result,
  CASE
    WHEN p.status = 'running' THEN 'Running'
    WHEN d.attempt >= coalesce(a.attempt, 0) THEN d.status ->> '$._tag'
    WHEN a.number IS NULL THEN 'Queued'
    WHEN a.result IS NULL THEN 'Suspended'
    WHEN a.result ->> '$._tag' = 'Success' THEN 'Succeeded'
  END AS state,
  d.status AS decision
FROM ${q("calls")} AS c
LEFT JOIN ${q("attempts")} AS a
  ON a.number = (SELECT max(number) FROM ${q("attempts")} WHERE logicalCallId = c.logicalCallId)
LEFT JOIN ${q("physicalCalls")} AS p ON p.physicalCallId = a.physicalCallId
LEFT JOIN ${q("decisions")} AS d ON d.logicalCallId = c.logicalCallId`,
  );

  yield* define(
    "VIEW",
    names.unanswered,
    `AS
SELECT logicalCallId FROM ${q("calls")}
EXCEPT
SELECT logicalCallId FROM ${q("attempts")} WHERE result ->> '$._tag' = 'Success'`,
  );

  // The calls without an outcome. The unary plus keeps SQLite from reading every call of
  // each function first.
  yield* define(
    "VIEW",
    names.unfinished,
    `AS
SELECT *
FROM ${q("status")}
WHERE logicalCallId IN (SELECT logicalCallId FROM ${q("unanswered")})
  AND state IN ('Queued', 'Running', 'Retrying', 'Suspended', 'Stopped')
  AND +functionId IN (SELECT functionId FROM ${q("functions")})`,
  );

  // The children that each suspended call last asked for. Earlier results are replayed
  // but must not wake the parent again.
  yield* define(
    "VIEW",
    names.waits,
    `AS
SELECT r.parentLogicalCallId AS parent, r.childLogicalCallId AS child
FROM ${q("unfinished")} AS u
JOIN ${q("requests")} AS r ON r.parentLogicalCallId = u.logicalCallId
WHERE u.state = 'Suspended'
  AND r.physicalCallId = (
    SELECT physicalCallId FROM ${q("requests")}
    WHERE parentLogicalCallId = u.logicalCallId
    ORDER BY sequence DESC LIMIT 1
  )`,
  );

  yield* define(
    "VIEW",
    names.running,
    `AS
SELECT p.physicalCallId, p.functionId, p.authorizedAt, (
  SELECT json_group_array(
    json_object('logicalCallId', a.logicalCallId, 'attempt', a.attempt) ORDER BY a.member
  )
  FROM ${q("attempts")} AS a WHERE a.physicalCallId = p.physicalCallId
) AS members
FROM ${q("physicalCalls")} AS p
WHERE p.status = 'running' AND p.functionId IN (SELECT functionId FROM ${q("functions")})`,
  );

  // The two histories as queries read them, with each value as canonical JSON.
  yield* define(
    "VIEW",
    history.physicalCalls.id,
    `AS
SELECT p.functionId, p.physicalCallId, p.status, p.authorizedAt,
  CASE WHEN p.completedAt IS NULL THEN '{"_tag":"None"}'
    ELSE '{"_tag":"Some","value":"' || p.completedAt || '"}' END AS completedAt,
  (
    SELECT '[' || group_concat(
      '{"attempt":' || a.attempt || ',"logicalCallId":"' || a.logicalCallId || '","result":'
      || coalesce('{"_tag":"Some","value":' || a.result || '}', '{"_tag":"None"}') || '}'
      , ',' ORDER BY a.member) || ']'
    FROM ${q("attempts")} AS a WHERE a.physicalCallId = p.physicalCallId
  ) AS calls
FROM ${q("physicalCalls")} AS p`,
  );

  yield* define(
    "VIEW",
    history.answers.id,
    `AS
SELECT c.functionId, c.memoKey AS key, 1 AS succeeded,
  coalesce(a.result -> '$.success', 'null') AS value
FROM ${q("calls")} AS c
JOIN ${q("attempts")} AS a ON a.logicalCallId = c.logicalCallId
WHERE a.result ->> '$._tag' = 'Success'
UNION ALL
SELECT c.functionId, c.memoKey, 0, 'null'
FROM ${q("calls")} AS c
JOIN ${q("decisions")} AS d ON d.logicalCallId = c.logicalCallId
WHERE d.status ->> '$._tag' IN ('Failed', 'Indeterminate')`,
  );

  // Created last, so a file that has it has everything above.
  const logicalCalls = yield* define(
    "VIEW",
    history.logicalCalls.id,
    `AS
SELECT functionId, logicalCallId, memoKey, input, attempt, CASE
    WHEN state IN ('Queued', 'Running', 'Suspended') THEN '{"_tag":"' || state || '"}'
    WHEN state = 'Succeeded'
      THEN '{"_tag":"Succeeded"' || coalesce(',"value":' || (result -> '$.success'), '') || '}'
    ELSE decision
  END AS status
FROM ${q("status")}`,
  );

  for (const { id, schema } of Object.values(history)) {
    views.defineRelation(id, schema, logicalCalls);
  }

  // `sql(name)` would split a name at its dots.
  const {
    functions,
    clock,
    inputReceipts,
    calls,
    physicalCalls,
    attempts,
    requests,
    decisions,
    status,
    unanswered,
    unfinished,
    waits,
    running: runningCalls,
  } = Rec.map(names, (name) => sql.literal(quoted(name)));

  const ids = (rows: readonly { readonly logicalCallId: string }[]) =>
    rows.map(({ logicalCallId }) => logicalCallId);

  // The driver replaces a lone surrogate in bound text. JSON escapes it instead.
  const text = (value: string) => sql`(${stringify(value)} ->> '$')`;

  return {
    /** Whether the file already holds this pipeline's history. */
    recorded: logicalCalls,

    // ---- Creating calls and deliveries ----

    /** The call for a key, if there is one. */
    getCallByKey: Effect.fnUntraced(function* (key: string) {
      const [found] = yield* sql<Pick<Call, "logicalCallId" | "since">>`
        SELECT logicalCallId, since FROM ${calls} WHERE memoKey = ${text(key)}`;

      return found;
    }, StorageError.refail),

    /** The uses that have no call yet. This anti-join drives computation. */
    listMissingCalls: Effect.fnUntraced(function* <A extends Use>(uses: View<A>) {
      const rows = yield* views.listCells(uses);

      const found = yield* sql<{ row: string }>`
        SELECT u.value AS row
        FROM json_each(${rows}) AS u
        WHERE NOT EXISTS (SELECT 1 FROM ${calls} WHERE memoKey = u.value ->> 0)
        ORDER BY u.key`.pipe(StorageError.refail);

      return yield* views.decodeCells(
        uses,
        found.map(({ row }) => row),
      );
    }),

    /** Records a new call or delivery. */
    createCall: Effect.fnUntraced(function* (call: {
      readonly logicalCallId: string;
      readonly memoKey: string;
      readonly functionId: string;
      readonly sequence: number;
      readonly input: Schema.Json;
      readonly since: number | undefined;
      readonly readyAt: number;
      readonly trace: typeof PhysicalCall.ParentSpan.Type | undefined;
    }) {
      const { logicalCallId, memoKey, functionId, sequence, since, readyAt, trace } = call;
      const input = yield* views.toJson(call.input);

      yield* write(
        sql`
          INSERT INTO ${calls}
            (logicalCallId, memoKey, functionId, sequence, input, since, readyAt, trace)
          VALUES (${logicalCallId}, ${text(memoKey)}, ${functionId}, ${sequence}, ${input},
            ${since ?? null}, ${readyAt}, ${trace ? stringify(trace) : null})`,
        history.logicalCalls.id,
      );
    }),

    /** Moves a call to an earlier input that needs it too. */
    updateCallPosition: (logicalCallId: string, since: number) =>
      write(sql`UPDATE ${calls} SET since = ${since} WHERE logicalCallId = ${logicalCallId}`),

    /** Links a suspended call to a child it asked for. */
    createRequest: Effect.fnUntraced(function* (request: LogicalCall.Dependency) {
      const { parentLogicalCallId, sequence, physicalCallId, childLogicalCallId } = request;
      const asked = yield* views.toJson(request.request);

      yield* write(
        sql`
          INSERT INTO ${requests}
            (parentLogicalCallId, sequence, physicalCallId, childLogicalCallId, request)
          VALUES (${parentLogicalCallId}, ${sequence}, ${physicalCallId}, ${childLogicalCallId},
            ${asked})`,
        history.requests.id,
      );
    }),

    /** How many requests a call has made, to number the next. */
    countRequests: Effect.fnUntraced(function* (parent: string) {
      const [found] = yield* sql<{ requests: number }>`
        SELECT count(*) AS requests FROM ${requests} WHERE parentLogicalCallId = ${parent}`;

      return found!.requests;
    }, StorageError.refail),

    /** Whether these children lead back to their parent. */
    checkCycle: Effect.fnUntraced(function* (parent: string, children: readonly string[]) {
      const [found] = yield* sql<{ cycle: number }>`
        WITH RECURSIVE reached (id) AS (
          SELECT value FROM json_each(${stringify(children)})
          UNION
          SELECT r.childLogicalCallId
          FROM reached
          CROSS JOIN ${unfinished} AS u ON u.logicalCallId = reached.id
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
          FROM ${calls} AS c, json_each(c.input, '$.changes') AS e
          WHERE c.functionId = ${outbox}
        )
        SELECT row, sum(copies) AS copies
        FROM change
        GROUP BY row
        HAVING sum(copies) <> 0
        ORDER BY copies`;

      return found.map(({ row, copies }) => ({ row: parse(row), copies }));
    }, StorageError.refail),

    /** The suspended calls that wait, directly or not, on a call whose result is lost. */
    listAbandonedCalls: StorageError.refail(
      sql<Call>`
        WITH RECURSIVE
        waiting AS MATERIALIZED (SELECT parent, child FROM ${waits}),
        lost (id) AS (
          SELECT w.parent
          FROM waiting AS w
          JOIN ${status} AS s ON s.logicalCallId = w.child
          WHERE s.state = 'Indeterminate'
          UNION
          SELECT w.parent FROM lost JOIN waiting AS w ON w.child = lost.id
        )
        SELECT functionId, logicalCallId, attempt, readyAt, since
        FROM ${unfinished}
        WHERE logicalCallId IN (SELECT id FROM lost)`,
    ),

    // ---- Running attempts ----

    /**
     * The queued calls that nothing needs any more. An outbox delivers in order, so it
     * needs only its oldest unacknowledged delivery, even one with no attempts left.
     */
    listIdleCalls: Effect.fnUntraced(function* (uses: readonly View<Use>[]) {
      const lists = yield* Effect.forEach(uses, views.listCells, { concurrency: 1 });
      // Join the arrays as text, so no row is parsed here.
      const rows = `[${lists.flatMap((list) => list.slice(1, -1) || []).join()}]`;

      const found = yield* sql<Pick<Call, "logicalCallId">>`
        SELECT u.logicalCallId
        FROM ${unfinished} AS u
        WHERE u.state = 'Queued'
          AND NOT EXISTS (
            SELECT 1
            FROM ${requests} AS r
            JOIN ${unfinished} AS parent ON parent.logicalCallId = r.parentLogicalCallId
            WHERE r.childLogicalCallId = u.logicalCallId
          )
          AND (u.functionId, u.sequence) NOT IN (
            SELECT c.functionId, min(c.sequence)
            FROM ${unanswered} AS n
            JOIN ${calls} AS c ON c.logicalCallId = n.logicalCallId
            JOIN ${functions} AS f ON f.functionId = c.functionId
            WHERE f.outbox
            GROUP BY c.functionId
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
          FROM ${unfinished} AS u
          WHERE u.logicalCallId NOT IN (SELECT value FROM json_each(${stringify(idle)}))
            AND (
              u.state IN ('Queued', 'Retrying')
              OR u.state = 'Suspended' AND EXISTS (
                SELECT 1 FROM ${waits} AS w
                WHERE w.parent = u.logicalCallId
                  AND NOT EXISTS (SELECT 1 FROM ${unfinished} WHERE logicalCallId = w.child)
              )
            )
        )
        SELECT functionId, logicalCallId, readyAt, state, input, trace,
          iif(state = 'Suspended', attempt, attempt + 1) AS attempt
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
     * When the next attempt comes due. It counts calls that nothing needs, since looking
     * for work too early is harmless.
     */
    getNextDueTime: Effect.fnUntraced(function* (now: number) {
      const [found] = yield* sql<{ at: number | null }>`
        SELECT min(readyAt) AS at FROM ${unfinished} WHERE readyAt > ${now}`;

      return found!.at ?? undefined;
    }, StorageError.refail),

    /** These calls, in this order. */
    listCallsById: (logicalCallIds: readonly string[]) =>
      StorageError.refail(
        sql<Call>`
          SELECT s.functionId, s.logicalCallId, s.attempt, s.readyAt, s.since
          FROM json_each(${stringify(logicalCallIds)}) AS i
          CROSS JOIN ${status} AS s ON s.logicalCallId = i.value
          ORDER BY i.key`,
      ),

    /** What a resumed call's requests returned, once for each distinct request. */
    listRequestResults: Effect.fnUntraced(function* (parent: string) {
      const found = yield* sql<{ request: string; result: string }>`
        SELECT r.request, s.result, min(r.sequence) AS sequence
        FROM ${requests} AS r
        JOIN ${status} AS s ON s.logicalCallId = r.childLogicalCallId
        WHERE r.parentLogicalCallId = ${parent} AND s.state IN ('Succeeded', 'Failed')
        GROUP BY r.request, s.result
        ORDER BY sequence`;

      return found.map(({ request, result }) => ({
        ...(parse(request) as object),
        result: parse(result),
      }));
    }, StorageError.refail),

    /** Records a start, with an attempt for each call in the batch. */
    createPhysicalCall: Effect.fnUntraced(function* (call: PhysicalCall.Running) {
      const { physicalCallId, functionId, authorizedAt } = call;

      yield* write(sql`
        INSERT INTO ${physicalCalls} (physicalCallId, functionId, status, authorizedAt)
        VALUES (${physicalCallId}, ${functionId}, 'running', ${DateTime.formatIso(authorizedAt)})`);

      const members = call.calls.map(({ logicalCallId, attempt }) => ({ logicalCallId, attempt }));

      yield* write(
        sql`
          INSERT INTO ${attempts} (physicalCallId, member, logicalCallId, attempt)
          SELECT ${physicalCallId}, key, value ->> 'logicalCallId', value ->> 'attempt'
          FROM json_each(${stringify(members)})
          ORDER BY key`,
        history.logicalCalls.id,
        history.physicalCalls.id,
      );
    }),

    /** The physical call that a worker is reporting on, if it's still running. */
    getRunningPhysicalCall: Effect.fnUntraced(function* (physicalCallId: string) {
      const [found] = yield* sql<Running>`
        SELECT * FROM ${runningCalls} WHERE physicalCallId = ${physicalCallId}`;

      return found && (yield* running(found));
    }, StorageError.refail),

    /** The physical calls that hold a slot. */
    listRunningPhysicalCalls: StorageError.refail(
      sql<Pick<Running, "physicalCallId">>`SELECT physicalCallId FROM ${runningCalls}`,
    ),

    /**
     * Records how a physical call and each of its attempts ended. A member without a
     * result is null.
     */
    updatePhysicalCall: Effect.fnUntraced(function* (
      { physicalCallId, status, completedAt }: PhysicalCall.PhysicalCall,
      results: readonly Schema.Json[],
    ) {
      const at = Option.getOrNull(Option.map(completedAt, DateTime.formatIso));
      const ended = yield* views.toJson(results);

      yield* write(sql`
        UPDATE ${physicalCalls} SET status = ${status}, completedAt = ${at}
        WHERE physicalCallId = ${physicalCallId}`);

      yield* write(
        sql`
          UPDATE ${attempts} SET result = r.value
          FROM json_each(${ended}) AS r
          WHERE physicalCallId = ${physicalCallId} AND member = r.key AND r.type <> 'null'`,
        history.answers.id,
        history.logicalCalls.id,
        history.physicalCalls.id,
      );
    }),

    /** Records the engine's choice to retry, stop or give up, replacing any earlier one. */
    setDecision: Effect.fnUntraced(function* (
      { logicalCallId, attempt, readyAt }: LogicalCall.Decision,
      decided: Schema.Json,
    ) {
      const chosen = yield* views.toJson(decided);

      yield* write(
        sql`
          INSERT INTO ${decisions} (logicalCallId, attempt, readyAt, status)
          VALUES (${logicalCallId}, ${attempt}, ${readyAt}, ${chosen})
          ON CONFLICT (logicalCallId) DO UPDATE SET
            attempt = excluded.attempt, readyAt = excluded.readyAt, status = excluded.status`,
        history.answers.id,
        history.logicalCalls.id,
      );
    }),

    /** Forgets a choice that a reopened pipeline makes again. */
    deleteDecision: (logicalCallId: string) =>
      write(
        sql`DELETE FROM ${decisions} WHERE logicalCallId = ${logicalCallId}`,
        history.logicalCalls.id,
      ),

    // ---- Accepting inputs and waiting ----

    /** The last input position and the next call number. */
    getClock: Effect.map(
      StorageError.refail(
        sql<{ position: number; nextSequence: number }>`
          SELECT position, nextSequence FROM ${clock}`,
      ),
      ([found]) => found ?? { position: 0, nextSequence: 0 },
    ),

    /** Advances them. */
    setClock: Effect.fnUntraced(function* (position: number, nextSequence: number) {
      yield* write(sql`DELETE FROM ${clock}`);
      yield* write(sql`INSERT INTO ${clock} VALUES (${position}, ${nextSequence})`);
    }),

    /** The insert that first accepted a keyed input. */
    getInputReceipt: Effect.fnUntraced(function* (inbox: string, key: string) {
      const [found] = yield* sql<{ id: string; since: number }>`
        SELECT id, since FROM ${inputReceipts} WHERE inbox = ${inbox} AND key = ${text(key)}`;

      return found;
    }, StorageError.refail),

    /** Records that an insert accepted it. */
    createInputReceipt: (inbox: string, key: string, id: string, since: number) =>
      write(sql`
        INSERT INTO ${inputReceipts} (inbox, key, id, since)
        VALUES (${inbox}, ${text(key)}, ${id}, ${since})`),

    /** The calls that inserts through a position still wait for. A delivery has no position. */
    listUnfinishedCallsThrough: (position: number, idle: readonly string[]) =>
      sql<Pick<Call, "logicalCallId">>`
        SELECT logicalCallId
        FROM ${unfinished}
        WHERE since <= ${position}
          AND logicalCallId NOT IN (SELECT value FROM json_each(${stringify(idle)}))`.pipe(
        Effect.map(ids),
        StorageError.refail,
      ),

    /** The unfinished calls that these uses share. */
    listUnfinishedCallsByKey: Effect.fnUntraced(function* (
      uses: View<Use>,
      idle: readonly string[],
    ) {
      const rows = yield* views.listCells(uses);

      const found = yield* sql<Pick<Call, "logicalCallId">>`
        SELECT logicalCallId
        FROM ${unfinished}
        WHERE +memoKey IN (SELECT value ->> 0 FROM json_each(${rows}))
          AND logicalCallId NOT IN (SELECT value FROM json_each(${stringify(idle)}))`.pipe(
        StorageError.refail,
      );

      return ids(found);
    }),

    /** The uses in a one-off query that still wait for an answer, and their calls. */
    listUnansweredUses: Effect.fnUntraced(function* <A extends Use>(uses: View<A>) {
      const rows = yield* views.listCells(uses);

      const found = yield* sql<{ row: string; logicalCallId: string | null }>`
        SELECT u.value AS row, c.logicalCallId
        FROM json_each(${rows}) AS u
        LEFT JOIN ${calls} AS c ON c.memoKey = u.value ->> 0
        WHERE c.logicalCallId IS NULL
          OR c.logicalCallId IN (SELECT logicalCallId FROM ${unfinished})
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

    /** The stopped call that keeps these from finishing, if any. */
    getBlockingStoppedCall: Effect.fnUntraced(function* (waiting: readonly string[]) {
      const [found] = yield* sql<Pick<Call, "logicalCallId">>`
        WITH RECURSIVE reached (id) AS (
          SELECT value FROM json_each(${stringify(waiting)})
          UNION
          SELECT w.child FROM reached CROSS JOIN ${waits} AS w ON w.parent = reached.id
        )
        SELECT logicalCallId
        FROM ${unfinished}
        WHERE state = 'Stopped' AND logicalCallId IN (SELECT id FROM reached)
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

      yield* write(sql`
        INSERT INTO ${functions} (functionId, outbox)
        SELECT value ->> 'id', value ->> 'outbox' FROM json_each(${stringify(declared)})`);
    }),

    /** The calls that need a new decision, and how their last attempt ended. */
    listRecoverableCalls: Effect.map(
      StorageError.refail(
        sql<
          Call & {
            readonly physical: PhysicalCall.PhysicalCall["status"] | null;
            readonly result: string | null;
          }
        >`
          SELECT functionId, logicalCallId, attempt, readyAt, since, physical, result
          FROM ${unfinished}
          WHERE state IN ('Retrying', 'Stopped')`,
      ),
      (found) =>
        found.map(({ result, ...call }) => ({
          ...call,
          result: result === null ? null : parse(result),
        })),
    ),

    /** The physical calls that lost their worker. */
    listInterruptedPhysicalCalls: sql<Running>`
      SELECT * FROM ${runningCalls} AS p
      WHERE NOT EXISTS (SELECT 1 FROM tb_leases WHERE physicalCallId = p.physicalCallId)`.pipe(
      Effect.flatMap(Effect.forEach(running, { concurrency: 1 })),
      StorageError.refail,
    ),
  };
});
