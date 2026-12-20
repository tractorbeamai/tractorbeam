import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { Database, DatabaseError } from "./database.ts";
import { make, type Version } from "./snapshots.ts";

export const layer = Layer.effect(
  Database,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`CREATE TABLE IF NOT EXISTS tb_versions (
    relation TEXT NOT NULL, revision INTEGER NOT NULL, row_data TEXT NOT NULL,
    PRIMARY KEY (relation, revision))`;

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

    return Database.of({
      ...db,
      commit: (body) =>
        sql
          .withTransaction(db.commit(body))
          .pipe(
            Effect.mapError((error) =>
              SqlError.isSqlError(error) ? DatabaseError.make({ cause: error }) : error,
            ),
          ),
    });
  }),
);
