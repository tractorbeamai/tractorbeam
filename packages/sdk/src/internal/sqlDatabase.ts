import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { DatabaseError, make, Database, type Backend, type Version } from "./database.ts";

export const layer = Layer.effect(
  Database,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`CREATE TABLE IF NOT EXISTS tb_versions (
    relation TEXT NOT NULL, revision INTEGER NOT NULL, row_data TEXT NOT NULL,
    PRIMARY KEY (relation, revision))`;

    // The latest transaction, so a commit whose reply was lost can be looked up.
    yield* sql`CREATE TABLE IF NOT EXISTS tb_commit (id TEXT NOT NULL)`;

    // `sql(name)` would split a name at its dots.
    const named = (relation: string) => sql.literal(`"${relation.replaceAll('"', '""')}"`);

    const backend: Backend = {
      create: Effect.fnUntraced(function* ({ id }) {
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
      }, DatabaseError.refail),
      get: (relation, key) =>
        sql<{ row: string }>`SELECT row FROM ${named(relation)} WHERE key = ${key}`.pipe(
          Effect.map(([found]) => found?.row),
          DatabaseError.refail,
        ),
      scan: (relation) =>
        sql<{ row: string }>`SELECT row FROM ${named(relation)}`.pipe(
          Effect.map((rows) => rows.map(({ row }) => row)),
          DatabaseError.refail,
        ),
      put: (relation, key, payload) =>
        sql`INSERT INTO ${named(relation)} (key, row) VALUES (${key}, ${payload})
      ON CONFLICT (key) DO UPDATE SET row = excluded.row`.pipe(DatabaseError.refail),
      delete: (relation, key) =>
        sql`DELETE FROM ${named(relation)} WHERE key = ${key}`.pipe(DatabaseError.refail),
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
      body: (backend: Backend) => Effect.Effect<A, E>,
    ) {
      // An unknown outcome leaves callers unsure which rows are current, so
      // nothing more may be written until the database reopens.
      if (unknown) {
        return yield* unknown;
      }

      const id = SecureRandom.uuidV4Unsafe();
      let written = Option.none<A>();

      return yield* body(backend).pipe(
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

    return make(backend, transact);
  }),
);
