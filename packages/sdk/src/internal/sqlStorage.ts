import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { DatabaseError, make, Storage, type Store, type Table, type Version } from "./storage.ts";
import { readPath } from "./value.ts";

// How one field of a row's JSON maps to a column. Strings and numbers use
// SQLite's own values. Anything else is JSON text. REAL holds every number,
// while SQLite can't read back a large whole number from an INTEGER column.
type Column = {
  readonly name: string;
  readonly path: readonly string[];
  readonly kind: "string" | "number" | "json";
  readonly nullable: boolean;
};

type Row = Readonly<Record<string, unknown>>;

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const Json = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownResult(Json);
const encodeJson = Schema.encodeResult(Json);
const parse = (text: unknown) => Result.getOrThrow(decodeJson(text));
const stringify = (value: unknown) => Result.getOrThrow(encodeJson(value));

const isString = (ast: SchemaAST.AST) =>
  SchemaAST.isString(ast) || (SchemaAST.isLiteral(ast) && typeof ast.literal === "string");

function column(path: readonly string[], ast: SchemaAST.AST): Column {
  const members = SchemaAST.isUnion(ast) ? ast.types : [ast];
  const values = members.filter((member) => !SchemaAST.isNull(member));
  const nullable = values.length < members.length;
  const name = path.join(".");

  // NULL can stand for null or for an absent field, but not both.
  if (values.length && !(nullable && SchemaAST.isOptional(ast))) {
    if (values.every(isString)) {
      return { name, path, kind: "string", nullable };
    }

    if (values.every(SchemaAST.isNumber)) {
      return { name, path, kind: "number", nullable };
    }
  }

  return { name, path, kind: "json", nullable: false };
}

const fieldsOf = (ast: SchemaAST.AST) =>
  SchemaAST.isObjects(ast) && !ast.indexSignatures.length ? ast.propertySignatures : [];

// One column per field. The fields of a struct inside the row, such as an
// inbox's event, get their own columns too. Anything deeper stays JSON.
function columnsOf({ schema }: Table<unknown>) {
  const row = SchemaAST.toEncoded(Schema.toCodecJson(schema).ast);

  return fieldsOf(row).flatMap(({ name, type }) => {
    const nested = SchemaAST.isOptional(type) ? [] : fieldsOf(type);
    const names = new Set(nested.map((field) => String(field.name).toLowerCase()));

    // SQLite ignores case in column names, so fields that differ only by case can't both have one.
    return nested.length && names.size === nested.length
      ? nested.map((field) => column([String(name), String(field.name)], field.type))
      : [column([String(name)], type)];
  });
}

function toRow(columns: readonly Column[], payload: string) {
  const row = parse(payload);

  return columns.map(({ path, kind, nullable }) => {
    const value = readPath(row, path);

    if (value === undefined || (value === null && nullable)) {
      return null;
    }

    if (kind === "json") {
      return stringify(value);
    }

    // SQLite text can't hold an unpaired surrogate, so keep such a string as JSON bytes.
    return typeof value === "string" && !value.isWellFormed()
      ? new TextEncoder().encode(stringify(value))
      : value;
  });
}

function fromRow(columns: readonly Column[], stored: Row) {
  const row: Record<string, unknown> = {};

  for (const { name, path, kind, nullable } of columns) {
    const value = stored[name];
    const parent = path.length > 1 ? ((row[path[0]!] ??= {}) as Record<string, unknown>) : row;
    const field = path.at(-1)!;

    if (value === null) {
      if (nullable) {
        parent[field] = null;
      }
    } else if (kind === "json") {
      parent[field] = parse(value);
    } else {
      parent[field] =
        typeof value === "object" ? parse(new TextDecoder().decode(value as Uint8Array)) : value;
    }
  }

  return stringify(row);
}

export const layer = Layer.effect(
  Storage,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`CREATE TABLE IF NOT EXISTS tb_versions (
    relation TEXT NOT NULL, revision INTEGER NOT NULL, row_data TEXT NOT NULL,
    PRIMARY KEY (relation, revision))`;

    // The latest transaction, so a commit whose reply was lost can be looked up.
    yield* sql`CREATE TABLE IF NOT EXISTS tb_commit (id TEXT NOT NULL)`;

    const layouts = new Map<string, readonly Column[]>();

    const store: Store = {
      create: Effect.fnUntraced(function* (table) {
        const columns = columnsOf(table);
        const name = quote(table.id);

        const definitions = columns.map(
          ({ name, kind }) => `${quote(name)} ${kind === "number" ? "REAL" : "TEXT"}`,
        );

        const statement = `CREATE TABLE ${name} (${['"key" TEXT PRIMARY KEY', ...definitions].join(", ")})`;

        // SQLite ignores case in names, so this also finds a table that would clash.
        const [existing] = yield* sql<{ statement: string }>`SELECT sql AS statement
      FROM sqlite_master WHERE type = 'table' AND name = ${table.id} COLLATE NOCASE`.pipe(
          DatabaseError.refail,
        );

        if (existing === undefined) {
          yield* sql.unsafe(statement).pipe(DatabaseError.refail);
        } else if (existing.statement !== statement) {
          return yield* DatabaseError.make({
            cause: `${table.id} is stored with other columns: ${existing.statement}`,
          });
        }

        layouts.set(table.id, columns);
      }),
      get: (relation, key) =>
        sql
          .unsafe<Row>(`SELECT * FROM ${quote(relation)} WHERE "key" = ?`, [key])
          .withoutTransform.pipe(
            Effect.map(([row]) => row && fromRow(layouts.get(relation)!, row)),
            DatabaseError.refail,
          ),
      scan: (relation) =>
        sql.unsafe<Row>(`SELECT * FROM ${quote(relation)}`).withoutTransform.pipe(
          Effect.map((rows) => rows.map((row) => fromRow(layouts.get(relation)!, row))),
          DatabaseError.refail,
        ),
      put: (relation, key, payload) => {
        const columns = layouts.get(relation)!;
        const names = ["key", ...columns.map(({ name }) => name)];

        return sql
          .unsafe(
            `INSERT OR REPLACE INTO ${quote(relation)} (${names.map(quote).join(", ")})
      VALUES (${names.map(() => "?").join(", ")})`,
            [key, ...toRow(columns, payload)],
          )
          .pipe(DatabaseError.refail);
      },
      delete: (relation, key) =>
        sql
          .unsafe(`DELETE FROM ${quote(relation)} WHERE "key" = ?`, [key])
          .pipe(DatabaseError.refail),
      version: (relation, revision) =>
        sql<Version>`SELECT revision, row_data AS payload FROM tb_versions
      WHERE relation = ${relation} ${revision === undefined ? sql`` : sql`AND revision = ${revision}`}
      ORDER BY revision DESC LIMIT 1`.pipe(
          Effect.map(([record]) => record),
          DatabaseError.refail,
        ),
      publish: (relation, payload) =>
        sql`INSERT INTO tb_versions (relation,revision,row_data)
      SELECT ${relation}, COALESCE(MAX(revision), 0) + 1, ${payload}
      FROM tb_versions WHERE relation = ${relation}`.pipe(DatabaseError.refail),
    };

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

    const transact = Effect.fnUntraced(function* <A, E>(
      body: (store: Store) => Effect.Effect<A, E>,
    ) {
      // An unknown outcome leaves callers unsure which rows are current, so
      // nothing more may be written until the storage reopens.
      if (unknown) {
        return yield* unknown;
      }

      const id = SecureRandom.uuidV4Unsafe();
      let written = Option.none<A>();

      return yield* body(store).pipe(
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

    return make(store, transact);
  }),
);
