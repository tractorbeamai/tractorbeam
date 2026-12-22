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

import {
  type Answers,
  changesOf,
  codec,
  DatabaseError,
  Database,
  feeds,
  finite,
  installs,
  type Reads,
  type Source,
  type Table,
  Transaction,
  usesOf,
  type View,
  ViewError,
} from "../database.ts";
import { type Fields, inputs, Plan, type Query } from "../query.ts";
import { parse, stringify } from "../value.ts";
import {
  type Columns,
  compile,
  decodeColumn,
  encodeColumn,
  failure,
  keyText,
  type Kind,
  number,
  quoted,
  row,
  type Statement,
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

function columnsOf(schema: Schema.Schema<unknown>): Columns {
  const { ast } = schema.pipe(Schema.toCodecJson, Schema.toEncoded);

  if (!SchemaAST.isObjects(ast)) {
    throw new Error("Expected a row schema");
  }

  return new Map(ast.propertySignatures.map(({ name, type }) => [String(name), kindOf(type)]));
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

const subquery = ({ sql, columns }: Statement): Statement => ({ sql: `(${sql})`, columns });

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

    // The views defined together with each table, and each view's name in SQLite.
    const installed = new Map<string, readonly View<unknown>[]>();
    const current = new Map<View<unknown>, Statement>();

    // Only open tables with the layout we would create. Check the format marker
    // first, before writing anything to a database from an older engine.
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

    yield* ensureTable(
      "tb_versions",
      "view_id TEXT NOT NULL, revision INTEGER NOT NULL, row_data TEXT NOT NULL, PRIMARY KEY (view_id, revision)",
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

    const unanswered = () => {
      throw new Error("Database queries require recorded function results");
    };

    const compileQuery = (query: Query<any>) =>
      Effect.try({
        try: () =>
          compile(query[Plan], {
            answers: unanswered,
            key: unanswered,
            source: (name) => {
              const table = tables.get(name);

              if (!table) {
                throw new Error(`Unknown table: ${name}`);
              }

              return table;
            },
          }),
        catch: (cause) => DatabaseError.make({ cause }),
      });

    // A view's query as SQL, with everything it reads inlined or named.
    const compileView = Effect.fnUntraced(function* (
      view: View<any>,
    ): Effect.fn.Return<Statement, DatabaseError> {
      const sources = new Map<string, Statement>();

      const compileSource = Effect.fnUntraced(function* (source: Source) {
        if (Plan in source) {
          return yield* compileQuery(source).pipe(Effect.map(subquery));
        }

        if ("query" in source) {
          return current.get(source) ?? (yield* compileView(source).pipe(Effect.map(subquery)));
        }

        const payload = yield* Schema.encodeEffect(source.schema.pipe(Schema.Array, codec))(
          source.copied,
        ).pipe(Effect.flatMap(canonical), DatabaseError.refail);

        const columns = columnsOf(source.schema);
        const fields = extract("value", columns) || "1";
        return { sql: `(SELECT ${fields} FROM json_each(${literal(payload)}))`, columns };
      });

      for (const name of inputs(view.query)) {
        const source = view.sources.get(name);

        if (!source) {
          return yield* DatabaseError.make({ cause: `Unknown query source: ${name}` });
        }

        const statement = yield* compileSource(source);
        sources.set(name, statement);
      }

      const answers = new Map<string, { recorded: string; settled: string }>();

      for (const [name, { recorded, settled }] of view.answers) {
        const values = yield* compileQuery(recorded);
        const ended = yield* compileQuery(settled);

        // A recorded JSON null is an answer. Only an unmatched key is terminally missing.
        const value = encodeColumn("r.value", values.columns.get("value")!);

        answers.set(name, {
          recorded: `(SELECT r.key, ${value} AS value FROM (${values.sql}) AS r)`,
          settled: `(SELECT s.key AS key, CASE WHEN r.key IS NOT NULL THEN ${value} END AS value
          FROM (${ended.sql}) AS s LEFT JOIN (${values.sql}) AS r ON r.key = s.key)`,
        });
      }

      return yield* Effect.try({
        try: () =>
          compile(
            view.query[Plan],
            {
              source: (name) => sources.get(name)!,
              answers: (name, includeFailures) =>
                answers.get(name)![includeFailures ? "settled" : "recorded"],
              key: (name) => view.answers.get(name)!.key,
            },
            columnsOf(view.schema),
          ),
        catch: (cause) => DatabaseError.make({ cause }),
      });
    });

    const select = (statement: Statement) => {
      const value = sql.literal(row(statement.columns, "r"));
      return sql<{
        rows: Uint8Array;
      }>`SELECT CAST('[' || coalesce(group_concat(${value}), '') || ']' AS BLOB) AS rows
        FROM (${sql.literal(statement.sql)}) AS r`.pipe(
        Effect.map(([found]) => jsonText(found!.rows)),
      );
    };

    const decode = <A>(schema: Schema.Schema<A>, payload: string) =>
      Schema.decodeEffect(codec(schema))(payload);

    const load = Effect.fnUntraced(function* <A>(view: View<A>, revision?: number) {
      const [record] = yield* sql<{ revision: number; payload: string }>`
        SELECT revision, row_data AS payload FROM tb_versions WHERE view_id = ${view.id}
        ${revision === undefined ? sql`` : sql`AND revision = ${revision}`}
        ORDER BY revision DESC LIMIT 1`;

      return {
        revision: record?.revision ?? 0,
        rows: record ? yield* decode(Schema.Array(view.schema), record.payload) : [],
      };
    }, DatabaseError.refail);

    const payloadOf = Effect.fnUntraced(function* (view: View<any>) {
      const source = current.get(view);

      const statement =
        source === undefined
          ? yield* compileView(view)
          : { sql: `SELECT * FROM ${source.sql}`, columns: source.columns };

      return yield* select(statement).pipe(
        Effect.mapError((cause) => {
          const reason = failure(cause.reason.cause);

          return reason === undefined
            ? DatabaseError.make({ cause })
            : ViewError.make({ view: view.id, cause: new RangeError(reason) });
        }),
      );
    });

    const rowsOf = (stale: ReadonlySet<View<unknown>>) =>
      Effect.fnUntraced(function* <A>(view: View<A>) {
        if (current.has(view) && !stale.has(view)) {
          const { rows } = yield* load(view);
          return rows;
        }

        const payload = yield* payloadOf(view);

        return yield* decode(Schema.Array(view.schema), payload).pipe(
          Effect.mapError((cause) => ViewError.make({ view: view.id, cause })),
        );
      });

    const reads = (stale: ReadonlySet<View<unknown>> = new Set()): Reads => ({
      rows: rowsOf(stale),
      uses: usesOf(rowsOf(stale)),
      get: Effect.fnUntraced(function* <A>(table: Table<A>, key: string) {
        const layout = yield* lookup(table.id);

        const [found] = yield* sql<{ row: Uint8Array }>`
          SELECT CAST(${sql.literal(row(layout.columns, "r"))} AS BLOB) AS row FROM ${named(table.id)} AS r WHERE ${named(layout.key)} = ${stringify(key)}`;

        return found && (yield* decode(table.schema, jsonText(found.row)));
      }, DatabaseError.refail),
      query: Effect.fnUntraced(function* <F extends Fields>(query: Query<F>) {
        const statement = yield* compileQuery(query);
        const payload = yield* select(statement);
        return yield* decode(query.schema.pipe(Schema.toType, Schema.Array), payload);
      }, DatabaseError.refail),
      memoKey: Effect.fnUntraced(function* (answers: Answers, input: unknown) {
        const { key } = answers;
        const payload = yield* Schema.encodeEffect(codec(answers.input))(input);
        const text = yield* canonical(payload).pipe(DatabaseError.refail);

        const [found] = yield* sql<{ key: string }>`SELECT
          ${sql.literal(keyText(key, literal(text)))} AS key`.pipe(DatabaseError.refail);

        return found!.key;
      }),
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

    return Database.of({
      ...reads(),
      read: finite(reads()),
      ...feeds(reactivity, load),
      define: Effect.fnUntraced(function* (...definitions) {
        const views = installs(definitions);

        for (const definition of definitions) {
          if ("query" in definition) {
            continue;
          }

          const { id } = definition;

          const columns = columnsOf(definition.schema);
          const key = primaryKey(columns);
          const fields = Array.from(columns, ([name, kind]) => `${quoted(name)} ${types[kind]}`);

          yield* ensureTable(
            id,
            [`${quoted(key)} TEXT PRIMARY KEY NOT NULL`, ...fields].join(", "),
          );

          const source = tableSource(id, columns, existing);
          tables.set(id, { sql: source, columns, key, put: upsert(id, key, columns) });
          installed.set(id, views);
        }

        // A view id can include an entire plan. Keep names short and only reuse
        // a name when the existing view has the same definition.
        let index = current.size;

        for (const view of views) {
          const statement = yield* compileView(view);

          while (true) {
            const name = `tb_view_${index++}`;
            const ddl = `CREATE VIEW ${quoted(name)} AS ${statement.sql}`;

            const [found] = yield* sql<{ sql: string }>`SELECT sql FROM sqlite_master
              WHERE type IN ('table', 'view', 'index') AND name = ${name} COLLATE NOCASE`;

            if (found && found.sql !== ddl) {
              continue;
            }

            if (!found) {
              yield* sql.unsafe(ddl);
            }

            current.set(view, { sql: quoted(name), columns: statement.columns });
            break;
          }
        }
      }, DatabaseError.refail),
      transaction: <A, E>(body: Effect.Effect<A, E, Transaction>) =>
        Effect.suspend(() => {
          const stale = new Set<View<unknown>>();

          const touch = (table: string) => {
            for (const view of installed.get(table) ?? []) {
              stale.add(view);
            }
          };

          const tx = Transaction.of({
            ...reads(stale),
            ...changesOf(rowsOf(stale), load),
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

          const refresh = Effect.gen(function* () {
            for (const view of stale) {
              const payload = yield* payloadOf(view);

              yield* sql`INSERT INTO tb_versions (view_id, revision, row_data)
                SELECT ${view.id}, COALESCE(MAX(revision), 0) + 1, ${payload}
                FROM tb_versions WHERE view_id = ${view.id}`.pipe(DatabaseError.refail);
            }
          });

          return transact(
            body.pipe(
              Effect.provideService(Transaction, tx),
              Effect.tap(() => refresh),
            ),
          ).pipe(
            // Even a transaction that failed may have landed, and subscribers check.
            Effect.ensuring(
              Effect.suspend(() => reactivity.invalidate(Array.from(stale, ({ id }) => id))),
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
  yield* db.define(...definitions);

  const hasSnapshot = Effect.fnUntraced(function* (id: string) {
    if (!tables.has("tb_versions")) {
      return false;
    }

    const found = yield* sql`SELECT 1 FROM tb_versions WHERE view_id = ${id} LIMIT 1`;
    return found.length > 0;
  });

  return { uses: db.uses, query: db.query, tables, hasSnapshot };
});
