import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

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
  cells,
  type Columns,
  compile,
  type Compiled,
  encodeColumn,
  extract,
  failure,
  fromCells,
  type Kind,
  listOf,
  nested,
  noSteps,
  number,
  pick,
  prune,
  quoted,
  reads,
  render,
  type Statement,
  stepsOf,
  stored,
  subquery,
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
  last?: { readonly from: string; readonly statement: Compiled };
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

// Rows as SQLite holds them: one cell for each column, in the order of its schema. A cell
// of kind `json` is JSON text, or `undefined` for an absent field.
type Rows = readonly (readonly unknown[])[];

function toCells(row: object, columns: Columns, write: (value: unknown) => string) {
  return Array.from(columns, ([name, kind]) => {
    const value: unknown = Object.hasOwn(row, name) ? Reflect.get(row, name) : undefined;

    if (kind === "json") {
      return value === undefined ? "undefined" : write(value);
    }

    return typeof value === "boolean" ? Number(value) : (value ?? null);
  });
}

// The same rows with only these columns, or undefined if SQLite would hold one differently.
// Rows stay the text that SQLite wrote until something needs their values.
function narrow(rows: string, from: Columns, to: Columns) {
  const names = [...from.keys()];

  if ([...to].some(([name, kind]) => from.get(name) !== kind)) {
    return undefined;
  }

  if (stringify(names) === stringify([...to.keys()])) {
    return rows;
  }

  const places = Array.from(to.keys(), (name) => names.indexOf(name));
  return stringify((parse(rows) as Rows).map((row) => places.map((place) => row[place])));
}

const transient = memoize((query: Query<any>) => makeView("query", query));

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

// Every table that a source reads, directly or through others.
function tablesOf(source: Source, found = new Set<string>(), seen = new Set<Source>()) {
  if (seen.has(source)) {
    return found;
  }

  seen.add(source);
  const view = Plan in source ? transient(source) : source;

  if ("query" in view) {
    for (const name of inputs(view.query)) {
      if (!view.sources.has(name)) {
        found.add(name);
      }
    }
  }

  for (const read of readsOf(view)) {
    tablesOf(read, found, seen);
  }

  return found;
}

// The first row listed for each key. Collecting the arrays before anything scans them
// matters: inside a scan SQLite may index a source first, which lists it in another order.
function firstOf(sources: readonly Statement[], columns: Columns): Statement {
  const lists: Columns = new Map([
    ["source", "number"],
    ["list", "json"],
  ]);

  const members = sources.map((source, index) => {
    const rows = `FROM ${subquery(union([source], columns).sql)} AS r`;

    return {
      sql: `(SELECT ${index} AS source, (SELECT json_group_array(${cells(columns, "r")}) ${rows}) AS list)`,
      columns: lists,
      steps: source.steps,
    };
  });

  const key = [...columns.keys()].indexOf("key");

  return {
    columns,
    steps: stepsOf(sources),
    sql: `(WITH _tb_lists AS MATERIALIZED (${union(members, lists).sql}),
      _tb_ranked AS (SELECT r.value, row_number() OVER (
        PARTITION BY r.value ->> ${key} ORDER BY l.source, r.key) AS place
        FROM _tb_lists AS l CROSS JOIN json_each(l.list) AS r)
      SELECT ${extract("r.value", columns)} FROM _tb_ranked AS r WHERE r.place = 1)`,
  };
}

// Tables need no services, which Table's contract states.
const derived = memoize(
  (schema: Schema.Schema<any>) =>
    schema.pipe(Schema.toCodecJson, Schema.fromJsonString) as unknown as Schema.Codec<any, string>,
);

const jsonCodec = memoize(
  (schema: Schema.Schema<any>) =>
    Schema.toCodecJson(schema) as unknown as Schema.Codec<any, Schema.Json>,
);

const codec = <A>(schema: Schema.Schema<A>): Schema.Codec<A, string> => derived(schema);

const arrayOf = memoize((schema: Schema.Schema<any>) => Schema.Array(schema));
const rowsOf = <A>(schema: Schema.Schema<A>): Schema.Schema<readonly A[]> => arrayOf(schema);

// The changes that turn some rows into others. Counting the copies of each row matches
// duplicates one to one.
function difference(before: Rows, after: Rows) {
  const copies = new Map<string, number>();

  for (const row of before) {
    const key = stringify(row);
    copies.set(key, (copies.get(key) ?? 0) + 1);
  }

  const unmatched = (row: readonly unknown[]) => {
    const key = stringify(row);
    const left = copies.get(key) ?? 0;
    copies.set(key, Math.max(0, left - 1));
    return left === 0;
  };

  const inserted = after.filter(unmatched);
  // What no later row matched is still counted.
  const removed = before.filter((row) => !unmatched(row));

  return [
    ...removed.map((row) => ({ tag: "Remove", row })),
    ...inserted.map((row) => ({ tag: "Insert", row })),
  ];
}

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

// Bind the key and the row's cells regardless of the number of columns. SQLite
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

    // The latest transaction, so a commit whose reply was lost can be looked up.
    yield* ensureTable("tb_commit", "id TEXT NOT NULL");

    // `sql(name)` would split a name at its dots.
    const named = (name: string) => sql.literal(quoted(name));

    // A function that writes this value's parts as JSON. SQLite writes each number, so
    // that equal values always have equal text.
    const canonical = Effect.fnUntraced(function* (value: unknown) {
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

      return write;
    });

    // Binds one JSON array, however many values a statement has, since workerd allows
    // only 100 parameters and 100 kB of text. A stored definition has no values to bind.
    const bind = (json: string, values: string[] | undefined) => {
      if (!values) {
        return literal(json);
      }

      const index = values.indexOf(json);
      return `?1, '$[${index < 0 ? values.push(json) - 1 : index}]'`;
    };

    // Rows bound with every column in `all`, as a source with these columns.
    const listed = (rows: string, values: string[] | undefined, columns: Columns, all = columns) =>
      listOf(
        `SELECT ${extract("r.value", columns, all) || '1 AS "_empty"'} FROM json_each(${bind(rows, values)}) AS r`,
        columns,
      );

    // The rows of the defined views read since a table they read last changed. The permit
    // keeps other fibers from reading rows that a transaction might roll back.
    const computed = new Map<View<unknown>, string>();

    // A view's rows, kept if it's defined. SQLite counts every table that a statement reads
    // through its views, once for each time it does, and workerd allows 100. So each defined
    // view runs alone, over the rows of those before it.
    const compute = Effect.fnUntraced(function* (
      view: View<unknown>,
    ): Effect.fn.Return<string, DatabaseError | ViewError> {
      const rows = computed.get(view) ?? (yield* rowsIn(view));

      if (current.has(view)) {
        computed.set(view, rows);
      }

      return rows;
    });

    // A source as SQL, with at least the wanted columns.
    const compileSource: (
      source: Source,
      values?: string[],
      wanted?: Wanted,
    ) => Effect.Effect<Statement, DatabaseError | ViewError> = Effect.fnUntraced(
      function* (source, values, wanted) {
        if (Plan in source) {
          return yield* compileSource(transient(source), values, wanted);
        }

        if ("query" in source) {
          if (values && current.has(source)) {
            const rows = yield* compute(source);
            const columns = columnsOf(source.schema);
            return listed(rows, values, pick(columns, wanted), columns);
          }

          return (
            current.get(source) ??
            (yield* compileView(source, values, wanted).pipe(Effect.map(nested)))
          );
        }

        if ("unionAll" in source) {
          return yield* compileUnion(source, values, wanted);
        }

        if ("first" in source) {
          const members = yield* Effect.forEach(
            source.first,
            (view) => compileSource(view, values),
            {
              concurrency: 1,
            },
          );

          return firstOf(members, columnsOf(source.schema));
        }

        if ("withRecursive" in source) {
          const { from, join } = source.withRecursive;
          const start = yield* compileSource(from, values, new Set(["id"]));
          const edges = yield* compileSource(join, values, new Set(["parent", "child"]));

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

        const encoded = yield* Schema.encodeEffect(source.schema.pipe(rowsOf, codec))(
          source.values,
        ).pipe(DatabaseError.refail);

        const rows = parse(encoded) as readonly object[];
        const write = yield* canonical(rows).pipe(DatabaseError.refail);
        const columns = pick(columnsOf(source.schema), wanted);
        const written = rows.map((row) => toCells(row, columns, write));
        return listed(stringify(written), values, columns);
      },
    );

    // Every row of each member. Computed rows are read together, since each source counts
    // toward SQLite's limit.
    const compileUnion = Effect.fnUntraced(function* (
      source: Extract<Source, { readonly unionAll: unknown }>,
      values?: string[],
      wanted?: Wanted,
    ): Effect.fn.Return<Statement, DatabaseError | ViewError> {
      const columns = pick(columnsOf(source.schema), wanted);
      const members: Statement[] = [];
      const shared: string[] = [];

      for (const member of source.unionAll) {
        const kept = values && "query" in member && current.has(member) ? member : undefined;
        const found = kept && (yield* compute(kept));
        const rows = found && narrow(found, columnsOf(kept.schema), columns);

        if (rows) {
          shared.push(rows.slice(1, -1));
        } else {
          const statement = yield* compileSource(member, values, wanted);
          members.push(statement);
        }
      }

      if (shared.length || !members.length) {
        const rows = `[${shared.filter((list) => list).join()}]`;
        members.push(listed(rows, values, columns));
      }

      const all = union(members, columns);
      return { ...all, sql: subquery(all.sql) };
    });

    // A view's query as SQL, with everything it reads inlined or named.
    const compileView = Effect.fnUntraced(function* (
      view: View<any>,
      values?: string[],
      wanted?: Wanted,
    ): Effect.fn.Return<Compiled, DatabaseError | ViewError> {
      const shape = shapeOf(view, wanted);
      const { plan } = shape;
      const sources = new Map<string, Statement>();

      for (const [name, columns] of shape.reads) {
        const source = view.sources.get(name);
        const statement = yield* source ? compileSource(source, values, columns) : lookup(name);
        const read = pick(statement.columns, columns);
        const partial = statement.partial === true || read.size < statement.columns.size;
        sources.set(name, { ...statement, columns: read, partial });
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

        const recorded = yield* compileView(transient(lookup.recorded), values);
        const ended = yield* compileView(transient(lookup.settled), values);
        const known = stored({ ...recorded, sql: subquery(recorded.sql) });

        // A recorded JSON null is an answer. Only an unmatched key is terminally missing.
        const value = encodeColumn("r.value", recorded.columns.get("value")!);

        answers.set(name, {
          recorded: {
            ...recorded,
            sql: `(SELECT r.key, ${value} AS value FROM (${recorded.sql}) AS r)`,
          },
          settled: {
            ...recorded,
            steps: stepsOf([known, ended]),
            sql: `(SELECT s.key AS key, CASE WHEN r.key IS NOT NULL THEN ${value} END AS value
          FROM (${ended.sql}) AS s LEFT JOIN ${known.sql} AS r ON r.key = s.key)`,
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

    const parameters = (values: readonly string[]) => (values.length ? [`[${values.join()}]`] : []);

    // The driver would replace a lone surrogate in text, so each row comes as bytes.
    const select = (statement: string, values: readonly unknown[]) =>
      sql
        .unsafe<{ row: Uint8Array }>(statement, values)
        .pipe(Effect.map((found) => `[${found.map(({ row }) => jsonText(row)).join()}]`));

    const decode = <A>(
      schema: Schema.Schema<A>,
      value: unknown,
    ): Effect.Effect<A, Schema.SchemaError> => Schema.decodeUnknownEffect(jsonCodec(schema))(value);

    const viewErrors = (view: View<any>) =>
      Effect.mapError((cause: SqlError.SqlError) => {
        const reason = failure(cause.reason.cause);

        return reason === undefined
          ? DatabaseError.make({ cause })
          : ViewError.make({ view: view.id, cause: new RangeError(reason) });
      });

    const rowsIn = Effect.fnUntraced(function* (
      view: View<any>,
      order: readonly string[] = [],
    ): Effect.fn.Return<string, DatabaseError | ViewError> {
      const values: string[] = [];
      const { steps, rows } = yield* compileView(view, values);
      const query = render({ steps, sql: rows(columnsOf(view.schema), order) });
      return yield* select(query, parameters(values)).pipe(viewErrors(view));
    });

    const reads: Reads = {
      rows: Effect.fnUntraced(function* (source, ...order) {
        const view = Plan in source ? transient(source) : source;
        const rows = yield* order.length ? rowsIn(view, order) : compute(view);
        const columns = columnsOf(view.schema);
        const values = (parse(rows) as Rows).map((row) => fromCells(row, columns));

        return yield* decode(source.schema.pipe(Schema.toType, rowsOf), values).pipe(
          Effect.mapError((cause) =>
            Plan in source
              ? DatabaseError.make({ cause })
              : ViewError.make({ view: source.id, cause }),
          ),
        );
      }),
      get: Effect.fnUntraced(function* <A>(table: Table<A>, key: string) {
        const layout = yield* lookup(table.id);

        const rows = yield* select(
          `SELECT CAST(${cells(layout.columns, "r")} AS BLOB) AS row FROM ${layout.sql} AS r WHERE ${quoted(layout.key)} = ?`,
          [stringify(key)],
        );

        const [found] = parse(rows) as Rows;
        return found && (yield* decode(table.schema, fromCells(found, layout.columns)));
      }, DatabaseError.refail),
    };

    // One read can take several statements, so no transaction may land between them.
    const permit = yield* Semaphore.make(1);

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

        current.set(view, { columns: statement.columns, sql: quoted(name), steps: noSteps });
        break;
      }
    });

    return Database.of({
      rows: (source, ...order) => permit.withPermit(reads.rows(source, ...order)),
      get: reads.get,
      // Reads the view only when the subscriber asks for more, so a slow one skips to
      // the latest rows instead of queueing every change.
      subscribe: <A>(view: View<A>) =>
        reactivity.stream([...tablesOf(view)], Effect.void).pipe(
          Stream.mapAccumEffect(
            (): Rows | undefined => undefined,
            Effect.fnUntraced(function* (seen) {
              const text = yield* permit.withPermit(compute(view));
              const rows = parse(text) as Rows;
              const columns = columnsOf(view.schema);

              const changes = yield* decode(
                view.schema.pipe(Change, Schema.Array),
                difference(seen ?? [], rows).map(({ tag, row }) => ({
                  _tag: tag,
                  row: fromCells(row, columns),
                })),
              ).pipe(Effect.mapError((cause) => ViewError.make({ view: view.id, cause })));

              return [rows, seen === undefined || changes.length ? [changes] : []] as const;
            }),
          ),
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
          partial: true,
          key,
          put: upsert(id, key, columns),
        });
      }, DatabaseError.refail),
      defineView: (view) => install(view).pipe(DatabaseError.refail),
      transaction: <A, E>(body: Effect.Effect<A, E, Transaction>) =>
        Effect.suspend(() => {
          const touched = new Set<string>();

          const written = (table: string) => {
            touched.add(table);

            for (const view of computed.keys()) {
              if (tablesOf(view).has(table)) {
                computed.delete(view);
              }
            }
          };

          const tx = Transaction.of({
            ...reads,
            put: Effect.fnUntraced(function* (table, row) {
              const encoded = yield* Schema.encodeEffect(codec(table.schema))(row);
              const value = parse(encoded) as object;
              const write = yield* canonical(value).pipe(DatabaseError.refail);
              // JSON has no undefined, so where a schema also allows null, an
              // undefined value reads back as null.
              const saved = yield* Schema.decodeEffect(codec(table.schema))(write(value));

              const layout = yield* lookup(table.id);
              const payload = stringify(toCells(value, layout.columns, write));

              yield* sql
                .unsafe(layout.put, [stringify(table.key(saved)), payload])
                .pipe(DatabaseError.refail);

              written(table.id);
              return saved;
            }),
            delete: Effect.fnUntraced(function* (table, key) {
              const layout = yield* lookup(table.id);

              yield* sql`DELETE FROM ${named(table.id)} WHERE ${named(layout.key)} = ${stringify(key)}`.pipe(
                DatabaseError.refail,
              );

              written(table.id);
            }),
          });

          return transact(Effect.provideService(body, Transaction, tx)).pipe(
            // The commit can fail too, and then none of the rows read since are current.
            Effect.onError(() => Effect.sync(() => computed.clear())),
            permit.withPermit,
            // Even a transaction that failed may have landed, and subscribers check.
            Effect.ensuring(Effect.suspend(() => reactivity.invalidate([...touched]))),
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

  return { rows: db.rows, tables };
});
