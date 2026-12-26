import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import { InvalidCursor } from "../../engine.ts";
import {
  type Source,
  type View,
  calledFunctions,
  Change,
  inputs,
  view as makeView,
  Plan,
  type Query,
} from "../../query/query.ts";
import { parse, stringify } from "../../query/value.ts";
import {
  DatabaseError,
  Database,
  type Reads,
  type Table,
  Transaction,
  ViewError,
} from "../database.ts";
import {
  type Columns,
  compile,
  decodeColumn,
  encodeColumn,
  failure,
  type Kind,
  noSteps,
  number,
  pick,
  prune,
  quoted,
  reads,
  render,
  row,
  type Statement,
  stepsOf,
  union,
  type Wanted,
} from "./query.ts";

const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

function kindOf(ast: SchemaAST.AST): Kind {
  if (SchemaAST.isOptional(ast)) {
    return "json";
  }

  if (SchemaAST.isUnion(ast)) {
    const kinds = new Set(ast.types.filter((type) => !SchemaAST.isNull(type)).map(kindOf));
    return kinds.size === 1 ? [...kinds][0]! : "json";
  }

  if (SchemaAST.isString(ast) || SchemaAST.isTemplateLiteral(ast)) {
    return "string";
  }

  if (SchemaAST.isNumber(ast)) {
    return "number";
  }

  if (SchemaAST.isBoolean(ast)) {
    return "boolean";
  }

  if (SchemaAST.isLiteral(ast)) {
    const kind = typeof ast.literal;

    if (kind === "string" || kind === "number" || kind === "boolean") {
      return kind;
    }
  }

  return "json";
}

// Schemas never change, and deriving a codec from one takes longer than most queries.
function memoize<K extends object, V>(derive: (key: K) => V) {
  const known = new WeakMap<K, V>();

  return (key: K) => {
    const found = known.get(key) ?? derive(key);
    known.set(key, found);
    return found;
  };
}

const columnsOf = memoize((schema: Schema.Schema<unknown>): Columns => {
  const { ast } = schema.pipe(Schema.toCodecJson, Schema.toEncoded);

  if (!SchemaAST.isObjects(ast)) {
    throw new Error("Expected a row schema");
  }

  return new Map(ast.propertySignatures.map(({ name, type }) => [String(name), kindOf(type)]));
});

// The parts of a view's SQL that depend only on its query and the columns its reader
// wants, with the last SQL made from them. The engine asks the same questions each time
// it looks for work, usually of the same sources.
type Shape = {
  readonly plan: Plan;
  readonly reads: ReadonlyMap<string, Wanted>;
  readonly columns: Columns;
  last?: { readonly from: string; readonly statement: Statement };
};

const shapes = memoize((_query: Query<any>) => new Map<string, Shape>());

function shapeOf({ query, schema }: View<any>, wanted: Wanted) {
  const known = shapes(query);
  const key = wanted ? stringify([...wanted]) : "";
  const found = known.get(key);

  if (found) {
    return found;
  }

  const plan = prune(query[Plan], wanted);
  const columns = pick(columnsOf(schema), new Set(Object.keys(plan.select)));
  const shape: Shape = { plan, reads: reads(plan), columns };
  known.set(key, shape);
  return shape;
}

const types = { number: "REAL", string: "TEXT", boolean: "INTEGER", json: "TEXT NOT NULL" };

function primaryKey(columns: Columns) {
  const names = new Set(Array.from(columns.keys(), (name) => name.toLowerCase()));
  let key = "__tb_key";

  while (names.has(key)) {
    key += "_";
  }

  return key;
}

const extract = (payload: string, columns: Columns) =>
  Array.from(
    columns,
    ([name, kind]) =>
      `${decodeColumn(`(${payload} -> ${literal(`$.${stringify(name)}`)})`, kind)} AS ${quoted(name)}`,
  ).join(", ");

// Rows held as JSON, one in each `r.value` that `from` reads. The limit removes nothing.
// It keeps SQLite from merging this into a join, which would parse the rows again for
// every row of the other side, and still lets it skip the columns that nothing reads.
const listed = (from: string, columns: Columns): Statement => ({
  sql: `(SELECT ${extract("r.value", columns) || "1"} FROM ${from} LIMIT -1)`,
  columns,
  steps: noSteps,
});

const transient = memoize((query: Query<any>) => makeView("query", query));

// Every view that a source reads, directly or through others.
function upstream(source: Source, found = new Set<View<unknown>>()) {
  const view = Plan in source ? transient(source) : source;

  if ("query" in view) {
    if (found.has(view)) {
      return found;
    }

    found.add(view);
  }

  for (const read of readsOf(view)) {
    upstream(read, found);
  }

  return found;
}

// What a source reads directly.
function readsOf(source: Exclude<Source, Query<any>>): readonly Source[] {
  if ("query" in source) {
    const lookups = [...source.lookups.values()];
    return [...source.sources.values(), ...lookups.flatMap((l) => [l.recorded, l.settled])];
  }

  if ("unionAll" in source) {
    return source.unionAll;
  }

  if ("first" in source) {
    return source.first;
  }

  return "withRecursive" in source ? [source.withRecursive.from, source.withRecursive.join] : [];
}

// Every table that a view reads, directly or through other views.
const tablesOf = (view: View<unknown>) =>
  new Set(
    [...upstream(view)].flatMap(({ query, sources }) =>
      [...inputs(query)].filter((name) => !sources.has(name)),
    ),
  );

// A source's rows as one JSON array.
const collected = ({ sql, columns }: Statement, order: readonly string[] = []) => {
  const by = order.length ? ` ORDER BY ${order.map((name) => `r.${quoted(name)}`).join()}` : "";
  const rows = `group_concat(${row(columns, "r")}${by})`;
  return `(SELECT '[' || coalesce(${rows}, '') || ']' FROM ${sql} AS r)`;
};

// The first row listed for each key. Collecting the arrays before anything scans them
// matters: inside a scan SQLite may index a source first, which lists it in another order.
function firstOf(sources: readonly Statement[], columns: Columns): Statement {
  const lists: Columns = new Map([
    ["source", "number"],
    ["list", "json"],
  ]);

  const members = sources.map((source, index) => ({
    sql: `(SELECT ${index} AS source, ${collected(source)} AS list)`,
    columns: lists,
    steps: source.steps,
  }));

  return {
    columns,
    steps: stepsOf(sources),
    sql: `(WITH _tb_lists AS MATERIALIZED (${union(members, lists).sql}),
      _tb_ranked AS (SELECT r.value, row_number() OVER (
        PARTITION BY r.value ->> '$.key' ORDER BY l.source, r.key) AS place
        FROM _tb_lists AS l CROSS JOIN json_each(l.list) AS r)
      SELECT ${extract("r.value", columns)} FROM _tb_ranked AS r WHERE r.place = 1)`,
  };
}

const subquery = (statement: Statement): Statement => ({ ...statement, sql: `(${statement.sql})` });

const Cursor = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Int]));
const decodeCursor = Schema.decodeUnknownEffect(Cursor);

const encodeCursor = (viewId: string, revision: number) =>
  Schema.encodeEffect(Cursor)([viewId, revision]).pipe(DatabaseError.refail);

// Tables need no services, which Table's contract states.
const derived = memoize(
  (schema: Schema.Schema<any>) =>
    schema.pipe(Schema.toCodecJson, Schema.fromJsonString) as unknown as Schema.Codec<any, string>,
);

const codec = <A>(schema: Schema.Schema<A>): Schema.Codec<A, string> => derived(schema);

const listOf = memoize((schema: Schema.Schema<any>) => Schema.Array(schema));
const rowsOf = <A>(schema: Schema.Schema<A>): Schema.Schema<readonly A[]> => listOf(schema);

// The changes that turn one JSON array of rows into another. Numbering the copies
// of each row matches duplicates one to one.
const difference = `WITH
  before AS MATERIALIZED (SELECT key, value, row_number() OVER (PARTITION BY value ORDER BY key) AS copy
    FROM json_each(?1)),
  after AS MATERIALIZED (SELECT key, value, row_number() OVER (PARTITION BY value ORDER BY key) AS copy
    FROM json_each(?2)),
  changes AS (
    SELECT 'Remove' AS tag, key, value FROM before WHERE (value, copy) NOT IN (SELECT value, copy FROM after)
    UNION ALL
    SELECT 'Insert' AS tag, key, value FROM after WHERE (value, copy) NOT IN (SELECT value, copy FROM before))
  SELECT CAST('[' || coalesce(group_concat('{"_tag":"' || tag || '","row":' || value || '}'
    ORDER BY tag DESC, key), '') || ']' AS BLOB) AS rows FROM changes`;

// SQLite's ->> turns a lone JSON surrogate into a three-byte sequence outside
// UTF-8. Read the JSON as bytes so the driver can't replace it with U+FFFD.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

function jsonText(bytes: Uint8Array) {
  let text = "";
  let start = 0;

  for (let i = bytes.indexOf(0xed); i >= 0; i = bytes.indexOf(0xed, i + 1)) {
    if (bytes[i + 1]! < 0xa0) {
      continue;
    }

    const code = 0xd000 | ((bytes[i + 1]! & 63) << 6) | (bytes[i + 2]! & 63);
    text += utf8.decode(bytes.subarray(start, i)) + `\\u${code.toString(16)}`;
    start = i + 3;
  }

  return text + utf8.decode(bytes.subarray(start));
}

// Bind the key and one encoded row regardless of the number of columns. SQLite
// requires a WHERE clause here to distinguish the upsert from a join condition.
function upsert(id: string, key: string, columns: Columns) {
  const fields = extract("payload", columns);

  const updates = Array.from(
    columns.keys(),
    (name) => `${quoted(name)} = excluded.${quoted(name)}`,
  );

  return `INSERT INTO ${quoted(id)}
    SELECT ?${fields ? `, ${fields}` : ""} FROM (SELECT ? AS payload) WHERE true
    ON CONFLICT (${quoted(key)}) DO ${updates.length ? `UPDATE SET ${updates.join(", ")}` : "NOTHING"}`;
}

// Preview a new relation with its declared columns but no stored rows.
function tableSource(id: string, columns: Columns, existing?: ReadonlySet<string>) {
  if (!existing || existing.has(id)) {
    return quoted(id);
  }

  const fields = Array.from(columns.keys(), (name) => `NULL AS ${quoted(name)}`);
  return `(SELECT ${fields.join(", ") || "1"} WHERE 0)`;
}

// Every query runs in SQLite. TypeScript only encodes rows and decodes results.
function make(existing?: ReadonlySet<string>) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const reactivity = yield* Reactivity.make;
    const tables = new Map<string, Statement & { key: string; put: string }>();

    const lookup = (id: string) => {
      const table = tables.get(id);
      return table
        ? Effect.succeed(table)
        : Effect.fail(DatabaseError.make({ cause: `Unknown table: ${id}` }));
    };

    // Keep registration order even when a transaction writes tables in a different order.
    const installed = new Map<string, Set<View<unknown>>>();
    const kept = new Set<View<unknown>>();
    const current = new Map<View<unknown>, Statement>();

    // Only open tables with the layout we would create.
    const ensureTable = Effect.fnUntraced(function* (id: string, fields: string) {
      const ddl = `CREATE TABLE ${quoted(id)} (${fields})`;

      const [found] = yield* sql<{ name: string; sql: string }>`SELECT name, sql FROM sqlite_master
        WHERE type IN ('table', 'view') AND name = ${id} COLLATE NOCASE`;

      if (!found) {
        if (!existing) {
          yield* sql.unsafe(ddl);
        }
      } else if (found.name !== id) {
        return yield* DatabaseError.make({
          cause: `Another table's name differs from ${id} only by case`,
        });
      } else if (found.sql !== ddl) {
        return yield* DatabaseError.make({
          cause: `Incompatible SQLite schema for ${id}; use a fresh database`,
        });
      }
    });

    // Revision zero represents an empty snapshot and never goes on disk.
    yield* ensureTable(
      "tb_versions",
      "view_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision > 0), row_data TEXT NOT NULL, PRIMARY KEY (view_id, revision)",
    );

    // The latest transaction, so a commit whose reply was lost can be looked up.
    yield* ensureTable("tb_commit", "id TEXT NOT NULL");

    // `sql(name)` would split a name at its dots.
    const named = (name: string) => sql.literal(quoted(name));

    // SQLite writes each number, so that equal values always have equal text.
    const canonical = Effect.fnUntraced(function* (payload: string) {
      const found = new Set<number>();

      const visit = (item: unknown) => {
        if (typeof item === "number" && !Number.isSafeInteger(item)) {
          found.add(item);
        } else if (Predicate.isObjectOrArray(item)) {
          for (const child of Object.values(item)) {
            visit(child);
          }
        }
      };

      const value = parse(payload);
      visit(value);

      const numbers = [...found];
      const texts = new Map<number, string>();

      if (numbers.length) {
        const spelled = yield* sql<{ text: string }>`SELECT
          ${sql.literal(number("CAST(value AS REAL)"))} AS text
          FROM json_each(${stringify(numbers.map(String))}) ORDER BY key`;

        for (const [index, { text }] of spelled.entries()) {
          texts.set(numbers[index]!, text);
        }
      }

      const write = (item: unknown): string => {
        if (typeof item === "number") {
          return texts.get(item) ?? String(item);
        }

        if (Array.isArray(item)) {
          return `[${item.map(write).join(",")}]`;
        }

        if (item === null || typeof item !== "object") {
          return stringify(item);
        }

        const fields = Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1));
        return `{${fields.map(([key, field]) => `${stringify(key)}:${write(field)}`).join(",")}}`;
      };

      return write(value);
    });

    // What a query that runs once can use, and a stored definition can't: the views
    // whose kept rows are out of date, and values to bind.
    type Run = { readonly stale: ReadonlySet<View<unknown>>; readonly values: string[] };

    // Binds one JSON array, however many values a statement has, since workerd allows
    // only 100 parameters and 100 kB of text.
    const bind = ({ values }: Run, json: string) => {
      const index = values.indexOf(json);
      return `?1, '$[${index < 0 ? values.push(json) - 1 : index}]'`;
    };

    const isKept = (source: Source, { stale }: Run): source is View<unknown> =>
      "query" in source && kept.has(source) && !stale.has(source);

    // The latest version of each view. One statement can read any number of them,
    // since SQLite limits how many subqueries a statement opens.
    const latest = (views: readonly View<unknown>[], columns: Columns, run: Run) =>
      listed(
        `json_each(${bind(run, stringify(views.map(({ id }) => id)))}) AS k
          CROSS JOIN tb_versions AS v ON v.view_id = k.value
            AND v.revision = (SELECT max(revision) FROM tb_versions WHERE view_id = k.value)
          CROSS JOIN json_each(v.row_data) AS r`,
        columns,
      );

    // Reads the kept members together, and computes the rest.
    const compileUnion = Effect.fnUntraced(function* (
      { schema, unionAll: sources }: Extract<Source, { unionAll: unknown }>,
      run: Run | undefined,
      wanted: Wanted,
    ) {
      const columns = pick(columnsOf(schema), wanted);
      const stored = run ? sources.filter((member) => isKept(member, run)) : [];
      const members = run && stored.length ? [latest(stored, columns, run)] : [];

      for (const member of sources) {
        if (!run || !isKept(member, run)) {
          const statement = yield* compileSource(member, run, wanted);
          members.push(statement);
        }
      }

      if (members.length === 1 && stored.length) {
        return members[0]!;
      }

      return members.length
        ? subquery(union(members, columns))
        : listed("json_each('[]') AS r", columns);
    });

    // A source as SQL, with at least the wanted columns.
    const compileSource: (
      source: Source,
      run?: Run,
      wanted?: Wanted,
    ) => Effect.Effect<Statement, DatabaseError> = Effect.fnUntraced(
      function* (source, run, wanted) {
        if (Plan in source) {
          return yield* compileSource(transient(source), run, wanted);
        }

        if ("query" in source) {
          if (run && isKept(source, run)) {
            return latest([source], pick(columnsOf(source.schema), wanted), run);
          }

          // An installed definition can't use the rows kept by the views it reads.
          const reusable = run && [...upstream(source)].some((read) => isKept(read, run));

          return (
            (reusable ? undefined : current.get(source)) ??
            (yield* compileView(source, run, wanted).pipe(Effect.map(subquery)))
          );
        }

        if ("unionAll" in source) {
          return yield* compileUnion(source, run, wanted);
        }

        if ("first" in source) {
          const members = yield* Effect.forEach(source.first, (view) => compileSource(view, run), {
            concurrency: 1,
          });

          return firstOf(members, columnsOf(source.schema));
        }

        if ("withRecursive" in source) {
          const { from, join } = source.withRecursive;
          const start = yield* compileSource(from, run, new Set(["id"]));
          const edges = yield* compileSource(join, run, new Set(["parent", "child"]));

          return {
            columns: start.columns,
            steps: stepsOf([start, edges]),
            sql: `(WITH RECURSIVE
            _tb_edges AS MATERIALIZED (SELECT parent, child FROM ${edges.sql}),
            _tb_reached(id) AS (SELECT id FROM ${start.sql}
              UNION SELECT e.child FROM _tb_reached AS r CROSS JOIN _tb_edges AS e WHERE e.parent = r.id)
            SELECT id FROM _tb_reached)`,
          };
        }

        if (!run) {
          return yield* DatabaseError.make({
            cause: "An installed view can't read outside values",
          });
        }

        const rows = yield* Schema.encodeEffect(source.schema.pipe(rowsOf, codec))(
          source.values,
        ).pipe(Effect.flatMap(canonical), DatabaseError.refail);

        return listed(`json_each(${bind(run, rows)}) AS r`, pick(columnsOf(source.schema), wanted));
      },
    );

    // A view's query as SQL, with everything it reads inlined or named.
    const compileView = Effect.fnUntraced(function* (
      view: View<any>,
      run?: Run,
      wanted?: Wanted,
    ): Effect.fn.Return<Statement, DatabaseError> {
      const shape = shapeOf(view, wanted);
      const { plan } = shape;
      const sources = new Map<string, Statement>();

      for (const [name, columns] of shape.reads) {
        const source = view.sources.get(name);
        const statement = yield* source ? compileSource(source, run, columns) : lookup(name);
        sources.set(name, statement);
      }

      // The columns matter too, since two kinds can share the same SQL.
      const from = stringify(
        Array.from(sources.values(), (s) => [s.sql, ...s.steps.keys(), ...s.columns]),
      );

      if (!view.lookups.size && shape.last?.from === from) {
        return shape.last.statement;
      }

      const answers = new Map<string, { recorded: Statement; settled: Statement }>();

      for (const name of calledFunctions(view.query)) {
        const lookup = view.lookups.get(name);

        if (!lookup) {
          return yield* DatabaseError.make({ cause: `Missing recorded results for ${name}` });
        }

        const values = yield* compileView(transient(lookup.recorded), run);
        const ended = yield* compileView(transient(lookup.settled), run);

        // A recorded JSON null is an answer. Only an unmatched key is terminally missing.
        const value = encodeColumn("r.value", values.columns.get("value")!);

        answers.set(name, {
          recorded: {
            ...values,
            sql: `(SELECT r.key, ${value} AS value FROM (${values.sql}) AS r)`,
          },
          settled: {
            ...values,
            steps: stepsOf([values, ended]),
            sql: `(SELECT s.key AS key, CASE WHEN r.key IS NOT NULL THEN ${value} END AS value
          FROM (${ended.sql}) AS s LEFT JOIN (${values.sql}) AS r ON r.key = s.key)`,
          },
        });
      }

      const statement = yield* Effect.try({
        try: () =>
          compile(
            plan,
            {
              source: (name) => sources.get(name)!,
              answers: (name, includeFailures) =>
                answers.get(name)![includeFailures ? "settled" : "recorded"],
              key: (name) => view.lookups.get(name)!.key,
            },
            shape.columns,
          ),
        catch: (cause) => DatabaseError.make({ cause }),
      });

      shape.last = { from, statement };
      return statement;
    });

    const payload = (statement: string, values: readonly unknown[]) =>
      sql
        .unsafe<{ rows: Uint8Array }>(statement, values)
        .pipe(Effect.map(([found]) => jsonText(found!.rows)));

    const parameters = (values: readonly string[]) => (values.length ? [`[${values.join()}]`] : []);

    const select = (
      source: Statement,
      values: readonly string[] = [],
      order: readonly string[] = [],
    ) =>
      payload(
        render({ ...source, sql: `SELECT CAST(${collected(source, order)} AS BLOB) AS rows` }),
        parameters(values),
      );

    const decode = <A>(schema: Schema.Schema<A>, payload: string) =>
      Schema.decodeEffect(codec(schema))(payload);

    // One version of a view, or the latest. Revision 0 has no rows.
    const load = Effect.fnUntraced(function* (view: View<any>, revision?: number) {
      const [record] = yield* sql<{ revision: number; payload: string }>`
        SELECT revision, row_data AS payload FROM tb_versions WHERE view_id = ${view.id}
        ${revision === undefined ? sql`` : sql`AND revision = ${revision}`}
        ORDER BY revision DESC LIMIT 1`;

      return record ?? { revision: 0, payload: "[]" };
    }, DatabaseError.refail);

    const changesBetween = Effect.fnUntraced(function* <A>(
      view: View<A>,
      before: string,
      after: string,
    ) {
      const changes = yield* payload(difference, [before, after]).pipe(DatabaseError.refail);

      return yield* decode(view.schema.pipe(Change, Schema.Array), changes).pipe(
        Effect.mapError((cause) => ViewError.make({ view: view.id, cause })),
      );
    });

    const viewErrors = (view: View<any>) =>
      Effect.mapError((cause: SqlError.SqlError) => {
        const reason = failure(cause.reason.cause);

        return reason === undefined
          ? DatabaseError.make({ cause })
          : ViewError.make({ view: view.id, cause: new RangeError(reason) });
      });

    const payloadOf = Effect.fnUntraced(function* (
      view: View<any>,
      stale: Run["stale"],
      order?: readonly string[],
    ) {
      const values: string[] = [];
      const source = yield* compileSource(view, { stale, values });

      return yield* select(source, values, order).pipe(viewErrors(view));
    });

    // The statements that refresh a view when everything it reads is current.
    const refreshes = new Map<View<unknown>, { sql: string; parameters: string[] }>();

    const refreshOf = Effect.fnUntraced(function* (view: View<unknown>, stale: Run["stale"]) {
      const reads = [...upstream(view)].filter((read) => read !== view);
      const settled = !reads.some((read) => stale.has(read));
      const found = settled && refreshes.get(view);

      if (found) {
        return found;
      }

      const values: string[] = [];
      const run = { stale, values };
      const source = yield* compileSource(view, run);
      const id = `json_extract(${bind(run, stringify(view.id))})`;

      const statement = {
        sql: render({
          ...source,
          sql: `INSERT INTO tb_versions (view_id, revision, row_data) VALUES (${id}, 1, ${collected(source)})
          ON CONFLICT (view_id, revision) DO UPDATE SET row_data = excluded.row_data`,
        }),
        parameters: parameters(values),
      };

      if (settled) {
        refreshes.set(view, statement);
      }

      return statement;
    });

    // Stores a stale view's current rows as its latest version.
    const refresh = Effect.fnUntraced(function* (view: View<unknown>, stale: Set<View<unknown>>) {
      if (view.materialized === "every" || view.materialized === "committed") {
        const payload = yield* payloadOf(view, stale);

        yield* sql`INSERT INTO tb_versions (view_id, revision, row_data)
          SELECT ${view.id}, COALESCE(MAX(revision), 0) + 1, ${payload}
          FROM tb_versions WHERE view_id = ${view.id}`.pipe(DatabaseError.refail);

        if (view.materialized === "committed") {
          yield* sql`DELETE FROM tb_versions WHERE view_id = ${view.id}
            AND revision < (SELECT max(revision) FROM tb_versions WHERE view_id = ${view.id})`.pipe(
            DatabaseError.refail,
          );
        }
      } else {
        const statement = yield* refreshOf(view, stale);
        yield* sql.unsafe(statement.sql, statement.parameters).pipe(viewErrors(view));
      }

      stale.delete(view);
    });

    const readsWith = (stale: Run["stale"] = new Set()): Reads => ({
      rows: Effect.fnUntraced(function* (source, ...order) {
        const view = Plan in source ? transient(source) : source;
        const payload = yield* payloadOf(view, stale, order);

        return yield* decode(source.schema.pipe(Schema.toType, rowsOf), payload).pipe(
          Effect.mapError((cause) =>
            Plan in source
              ? DatabaseError.make({ cause })
              : ViewError.make({ view: source.id, cause }),
          ),
        );
      }),
      get: Effect.fnUntraced(function* <A>(table: Table<A>, key: string) {
        const layout = yield* lookup(table.id);

        const [found] = yield* sql<{ row: Uint8Array }>`
          SELECT CAST(${sql.literal(row(layout.columns, "r"))} AS BLOB) AS row FROM ${named(table.id)} AS r WHERE ${named(layout.key)} = ${stringify(key)}`;

        return found && (yield* decode(table.schema, jsonText(found.row)));
      }, DatabaseError.refail),
    });

    let unknown: DatabaseError | undefined;

    // A connection can fail after the database commits. Report what happened,
    // since a caller that assumes a rollback would write over newer rows.
    const landed = (id: string, cause: SqlError.SqlError) =>
      sql`SELECT id FROM tb_commit WHERE id = ${id}`.pipe(
        Effect.mapBoth({
          onSuccess: (found) => found.length > 0,
          onFailure: () => {
            unknown = DatabaseError.make({ cause });
            return unknown;
          },
        }),
      );

    const transact = Effect.fnUntraced(function* <A, E>(body: Effect.Effect<A, E>) {
      // An unknown outcome leaves callers unsure which rows are current, so
      // nothing more may be written until the database reopens.
      if (unknown) {
        return yield* unknown;
      }

      const id = SecureRandom.uuidV4Unsafe();
      let written = Option.none<A>();

      return yield* body.pipe(
        Effect.tap((value) =>
          Effect.gen(function* () {
            yield* sql`DELETE FROM tb_commit`;
            yield* sql`INSERT INTO tb_commit (id) VALUES (${id})`;
            written = Option.some(value);
          }).pipe(DatabaseError.refail),
        ),
        sql.withTransaction,
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (!SqlError.isSqlError(error)) {
              return yield* Effect.fail(error);
            }

            if (Option.isSome(written) && (yield* landed(id, error))) {
              return written.value;
            }

            return yield* DatabaseError.make({ cause: error });
          }),
        ),
      );
    });

    // A view id can include an entire plan.
    // Keep names short and only reuse a name when the existing view has the same
    // definition.
    const install = Effect.fnUntraced(function* (view: View<unknown>) {
      let index = current.size;
      const statement = yield* compileView(view);

      while (true) {
        const name = `tb_view_${index++}`;
        const ddl = `CREATE VIEW ${quoted(name)} AS ${render(statement)}`;

        const [found] = yield* sql<{ sql: string }>`SELECT sql FROM sqlite_master
          WHERE type IN ('table', 'view', 'index') AND name = ${name} COLLATE NOCASE`;

        if (found && found.sql !== ddl) {
          continue;
        }

        if (!found) {
          yield* sql.unsafe(ddl);
        }

        current.set(view, { ...statement, sql: quoted(name), steps: noSteps });
        break;
      }
    });

    return Database.of({
      ...readsWith(),
      snapshot: Effect.fnUntraced(function* <A>(view: View<A>) {
        const { revision, payload } = yield* load(view);
        const rows = yield* decode(rowsOf(view.schema), payload);
        return { rows, cursor: yield* encodeCursor(view.id, revision) };
      }, DatabaseError.refail),
      subscribe: <A>(view: View<A>, after: string) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const [viewId, revision] = yield* decodeCursor(after).pipe(
              Effect.mapError((cause) => InvalidCursor.make({ cause })),
            );

            const start = yield* load(view, revision);

            if (viewId !== view.id || start.revision !== revision) {
              return yield* InvalidCursor.make();
            }

            // Look for a version only when the subscriber asks for more, so a slow one
            // skips to the latest instead of queueing every version.
            return reactivity.stream([view.id], Effect.void).pipe(
              Stream.mapAccumEffect(
                () => revision,
                Effect.fnUntraced(function* (seen) {
                  const latest = yield* load(view);

                  if (latest.revision === seen) {
                    return [seen, []] as const;
                  }

                  const previous = yield* load(view, seen);
                  const cursor = yield* encodeCursor(view.id, latest.revision);
                  const changes = yield* changesBetween(view, previous.payload, latest.payload);
                  return [latest.revision, [{ cursor, changes }]] as const;
                }, DatabaseError.refail),
              ),
            );
          }),
        ),
      defineTable: Effect.fnUntraced(function* ({ id, schema }) {
        const columns = columnsOf(schema);
        const key = primaryKey(columns);
        const fields = Array.from(columns, ([name, kind]) => `${quoted(name)} ${types[kind]}`);

        yield* ensureTable(id, [`${quoted(key)} TEXT PRIMARY KEY NOT NULL`, ...fields].join(", "));

        const source = tableSource(id, columns, existing);

        tables.set(id, {
          sql: source,
          columns,
          steps: noSteps,
          key,
          put: upsert(id, key, columns),
        });
      }, DatabaseError.refail),
      defineView: Effect.fnUntraced(function* (view, sources) {
        if (view.materialized === true) {
          // Recompute on reopen because the query may have changed.
          yield* refresh(view, new Set([view]));
        } else {
          yield* install(view);
        }

        if (!view.materialized) {
          return;
        }

        kept.add(view);

        // Rows kept in place change only with the tables they come from.
        const written = view.materialized === true ? tablesOf(view) : sources.map(({ id }) => id);

        for (const id of written) {
          const views = installed.get(id) ?? new Set<View<unknown>>();
          views.add(view);
          installed.set(id, views);
        }
      }, DatabaseError.refail),
      transaction: <A, E>(body: Effect.Effect<A, E, Transaction>) =>
        Effect.suspend(() => {
          const stale = new Set<View<unknown>>();
          const touched = new Set<View<unknown>>();

          const touch = (table: string) => {
            for (const view of installed.get(table) ?? []) {
              touched.add(view);
              stale.add(view);
            }
          };

          // The stale views, each after those it reads.
          const outdated = () => [...kept].filter((view) => stale.has(view));
          const current = readsWith(stale);

          // Refreshes what many reads share before this one computes it again.
          const share = Effect.fnUntraced(function* (view: Parameters<typeof upstream>[0]) {
            const needed = upstream(view);

            for (const source of outdated()) {
              if (source.materialized === true && needed.has(source)) {
                yield* refresh(source, stale);
              }
            }
          });

          const tx = Transaction.of({
            ...current,
            rows: Effect.fnUntraced(function* (view, ...order) {
              yield* share(view);
              return yield* current.rows(view, ...order);
            }),
            // This transaction adds its versions last, so the latest is still the one before it.
            changes: Effect.fnUntraced(function* (view) {
              yield* share(view);
              const after = yield* payloadOf(view, stale);
              const before = yield* load(view);
              return yield* changesBetween(view, before.payload, after);
            }),
            put: Effect.fnUntraced(function* (table, row) {
              const encoded = yield* Schema.encodeEffect(codec(table.schema))(row);
              const payload = yield* canonical(encoded).pipe(DatabaseError.refail);
              // JSON has no undefined, so where a schema also allows null, an
              // undefined value reads back as null.
              const saved = yield* Schema.decodeEffect(codec(table.schema))(payload);

              const layout = yield* lookup(table.id);

              yield* sql
                .unsafe(layout.put, [stringify(table.key(saved)), payload])
                .pipe(DatabaseError.refail);

              touch(table.id);
              return saved;
            }),
            delete: Effect.fnUntraced(function* (table, key) {
              const layout = yield* lookup(table.id);

              yield* sql`DELETE FROM ${named(table.id)} WHERE ${named(layout.key)} = ${stringify(key)}`.pipe(
                DatabaseError.refail,
              );

              touch(table.id);
            }),
          });

          const publish = Effect.suspend(() =>
            Effect.forEach(outdated(), (view) => refresh(view, stale), {
              concurrency: 1,
              discard: true,
            }),
          );

          return transact(
            body.pipe(
              Effect.provideService(Transaction, tx),
              Effect.tap(() => publish),
            ),
          ).pipe(
            // Even a transaction that failed may have landed, and subscribers check.
            Effect.ensuring(
              Effect.suspend(() => reactivity.invalidate(Array.from(touched, ({ id }) => id))),
            ),
          );
        }),
    });
  });
}

export const layer = Layer.effect(Database, make());

export const preview = Effect.fnUntraced(function* (definitions: readonly Table<any>[]) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table'`;
  const tables = new Set(rows.map(({ name }) => name));
  const db = yield* make(tables);

  for (const table of definitions) {
    yield* db.defineTable(table);
  }

  const hasSnapshot = Effect.fnUntraced(function* (id: string) {
    if (!tables.has("tb_versions")) {
      return false;
    }

    const found = yield* sql`SELECT 1 FROM tb_versions WHERE view_id = ${id} LIMIT 1`;
    return found.length > 0;
  });

  return { rows: db.rows, tables, hasSnapshot };
});
