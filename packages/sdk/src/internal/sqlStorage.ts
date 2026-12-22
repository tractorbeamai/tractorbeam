import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { DatabaseError, make, Storage, type Transaction, type Version } from "./storage.ts";

export const layer = Layer.effect(
  Storage,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`CREATE TABLE IF NOT EXISTS tb_versions (
    relation TEXT NOT NULL, revision INTEGER NOT NULL, row_data TEXT NOT NULL,
    PRIMARY KEY (relation, revision))`;

    // The latest transaction, so a commit whose reply was lost can be looked up.
    yield* sql`CREATE TABLE IF NOT EXISTS tb_commit (id TEXT NOT NULL)`;

    const db = make(
      (name, revision) =>
        sql<Version>`SELECT revision, row_data AS payload FROM tb_versions
      WHERE relation = ${name} ${revision === undefined ? sql`` : sql`AND revision = ${revision}`}
      ORDER BY revision DESC LIMIT 1`.pipe(
          Effect.map(([record]) => record),
          DatabaseError.refail,
        ),
      (writes) =>
        Effect.forEach(
          writes,
          ([name, payload]) =>
            sql`INSERT INTO tb_versions (relation,revision,row_data)
          SELECT ${name}, COALESCE(MAX(revision), 0) + 1, ${payload}
          FROM tb_versions WHERE relation = ${name}`.pipe(DatabaseError.refail),
          { discard: true, concurrency: 1 },
        ),
    );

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

    const commit = Effect.fnUntraced(function* <A, E>(body: Effect.Effect<A, E, Transaction>) {
      // An unknown outcome leaves callers unsure which rows are current, so
      // nothing more may be written until the storage reopens.
      if (unknown) {
        return yield* unknown;
      }

      const id = SecureRandom.uuidV4Unsafe();
      let written = Option.none<A>();

      return yield* db.commit(body).pipe(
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

    return Storage.of({ ...db, commit });
  }),
);
