import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Schema from "effect/Schema";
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
import { compile, failure, keyText, number } from "./query.ts";

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

// Every query runs in SQLite. TypeScript only encodes rows and decodes results.
function make(existing?: ReadonlySet<string>) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const reactivity = yield* Reactivity.make;
    const tables = new Set<string>();
    // The views defined together with each table, and each view's name in SQLite.
    const installed = new Map<string, readonly View<unknown>[]>();
    const current = new Map<View<unknown>, string>();

    if (!existing) {
      yield* sql`CREATE TABLE IF NOT EXISTS tb_versions (
    relation TEXT NOT NULL, revision INTEGER NOT NULL, row_data TEXT NOT NULL,
    PRIMARY KEY (relation, revision))`;

      // The latest transaction, so a commit whose reply was lost can be looked up.
      yield* sql`CREATE TABLE IF NOT EXISTS tb_commit (id TEXT NOT NULL)`;

      // Views hold no data, and an earlier version of the pipeline may have left others.
      const old = yield* sql<{ name: string }>`SELECT name FROM sqlite_master
      WHERE type = 'view' AND name LIKE 'tb_view_%'`;

      for (const { name } of old) {
        yield* sql`DROP VIEW ${sql.literal(quoted(name))}`;
      }
    }

    // `sql(name)` would split a name at its dots.
    const named = (relation: string) => sql.literal(quoted(relation));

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
            relation: (name) => {
              // A newly declared inbox or function has no stored rows yet.
              if (existing) {
                return existing.has(name) ? quoted(name) : "(SELECT NULL AS row WHERE 0)";
              }

              if (!tables.has(name)) {
                throw new Error(`Unknown table: ${name}`);
              }

              return quoted(name);
            },
          }),
        catch: (cause) => DatabaseError.make({ cause }),
      });

    // A view's query as SQL, with everything it reads inlined or named.
    const compileView = Effect.fnUntraced(function* (
      view: View<any>,
    ): Effect.fn.Return<string, DatabaseError> {
      const relations = new Map<string, string>();

      const relation = Effect.fnUntraced(function* (source: Source) {
        if (Plan in source) {
          return `(${yield* compileQuery(source)})`;
        }

        if ("query" in source) {
          const name = current.get(source);
          return name === undefined ? `(${yield* compileView(source)})` : quoted(name);
        }

        const payload = yield* Schema.encodeEffect(source.schema.pipe(Schema.Array, codec))(
          source.copied,
        ).pipe(Effect.flatMap(canonical), DatabaseError.refail);

        const rows = literal(payload);
        return `(SELECT ${rows} -> key AS row FROM json_each(${rows}))`;
      });

      for (const name of inputs(view.query)) {
        const source = view.sources.get(name);

        if (!source) {
          return yield* DatabaseError.make({ cause: `Unknown relation: ${name}` });
        }

        const statement = yield* relation(source);
        relations.set(name, statement);
      }

      const answers = new Map<string, string>();

      for (const [name, { recorded, settled }] of view.answers) {
        const values = yield* compileQuery(recorded);
        const ended = yield* compileQuery(settled);

        answers.set(
          name,
          `(SELECT row -> '$.key' AS key, row -> '$.value' AS value FROM (${values})
            UNION ALL SELECT row -> '$.key', NULL FROM (${ended}))`,
        );
      }

      return yield* Effect.try({
        try: () =>
          compile(view.query[Plan], {
            relation: (name) => relations.get(name)!,
            answers: (name) => answers.get(name)!,
            key: (name) => view.answers.get(name)!.key,
          }),
        catch: (cause) => DatabaseError.make({ cause }),
      });
    });

    const select = (statement: string) =>
      sql<{ rows: string }>`SELECT '[' || coalesce(group_concat(row), '') || ']' AS rows
        FROM (${sql.literal(statement)})`.pipe(Effect.map(([found]) => found!.rows));

    const decode = <A>(schema: Schema.Schema<A>, payload: string) =>
      Schema.decodeEffect(codec(schema))(payload);

    const load = Effect.fnUntraced(function* <A>(view: View<A>, revision?: number) {
      const [record] = yield* sql<{ revision: number; payload: string }>`
        SELECT revision, row_data AS payload FROM tb_versions WHERE relation = ${view.id}
        ${revision === undefined ? sql`` : sql`AND revision = ${revision}`}
        ORDER BY revision DESC LIMIT 1`;

      return {
        revision: record?.revision ?? 0,
        rows: record ? yield* decode(Schema.Array(view.schema), record.payload) : [],
      };
    }, DatabaseError.refail);

    const payloadOf = Effect.fnUntraced(function* (view: View<any>) {
      const name = current.get(view);

      const statement =
        name === undefined ? yield* compileView(view) : `SELECT row FROM ${quoted(name)}`;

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
        const [found] = yield* sql<{ row: string }>`
          SELECT row FROM ${named(table.id)} WHERE key = ${key}`;

        return found && (yield* decode(table.schema, found.row));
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

          yield* sql`CREATE TABLE IF NOT EXISTS ${named(id)}
            (key TEXT PRIMARY KEY, row TEXT NOT NULL)`;

          // SQLite ignores case in table names, so another relation may already own this one.
          const found =
            yield* sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${id}`;

          if (!found.length) {
            return yield* DatabaseError.make({
              cause: `Another table's name differs from ${id} only by case`,
            });
          }

          tables.add(id);
          installed.set(id, views);
        }

        for (const view of views) {
          const statement = yield* compileView(view);
          const name = `tb_view_${current.size}`;
          yield* sql`CREATE VIEW ${named(name)} AS ${sql.literal(statement)}`;
          current.set(view, name);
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

              yield* sql`INSERT INTO ${named(table.id)} (key, row)
                VALUES (${table.key(saved)}, ${payload})
                ON CONFLICT (key) DO UPDATE SET row = excluded.row`.pipe(DatabaseError.refail);

              touch(table.id);
              return saved;
            }),
            delete: (table, key) => {
              touch(table.id);
              return sql`DELETE FROM ${named(table.id)} WHERE key = ${key}`.pipe(
                DatabaseError.refail,
              );
            },
          });

          const refresh = Effect.gen(function* () {
            for (const view of stale) {
              const payload = yield* payloadOf(view);

              yield* sql`INSERT INTO tb_versions (relation, revision, row_data)
                SELECT ${view.id}, COALESCE(MAX(revision), 0) + 1, ${payload}
                FROM tb_versions WHERE relation = ${view.id}`.pipe(DatabaseError.refail);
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

export const preview = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table'`;
  const tables = new Set(rows.map(({ name }) => name));
  const { uses, query } = yield* make(tables);

  const hasSnapshot = Effect.fnUntraced(function* (id: string) {
    if (!tables.has("tb_versions")) {
      return false;
    }

    const found = yield* sql`SELECT 1 FROM tb_versions WHERE relation = ${id} LIMIT 1`;
    return found.length > 0;
  });

  return { uses, query, tables, hasSnapshot };
});

export const layerMemory = layer.pipe(
  Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
  Layer.orDie,
);
