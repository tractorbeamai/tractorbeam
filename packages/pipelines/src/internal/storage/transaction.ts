import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";

import { quoted } from "./query.ts";

export class StorageError extends Schema.TaggedError<StorageError>(
  "@tractorbeam/pipelines/internal/storage/StorageError",
)("StorageError", { cause: Schema.Defect() }) {
  static refail<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, StorageError, R> {
    return Effect.mapError(effect, (cause) =>
      Schema.is(StorageError)(cause) ? cause : StorageError.make({ cause }),
    );
  }
}

/** Every write needs one, so nothing can commit half a step. */
export class Transaction extends Context.Service<
  Transaction,
  {
    /** Drops the kept rows of every view that reads one of these relations. */
    readonly changed: (relations: readonly string[]) => void;
  }
>()("@tractorbeam/pipelines/internal/storage/transaction") {}

/** Runs a statement that changes these relations, as queries name them. */
export const write = Effect.fnUntraced(function* <A extends object>(
  statement: Statement.Statement<A>,
  ...relations: readonly string[]
) {
  const { changed } = yield* Transaction;
  const rows = yield* StorageError.refail(statement);
  changed(relations);
  return rows;
});

/**
 * Creates a table, index or view, or checks that the one on file is the same. Returns
 * whether it exists now, since a preview creates nothing.
 */
export const definer = (sql: SqlClient.SqlClient, preview: boolean) =>
  Effect.fnUntraced(function* (kind: "TABLE" | "INDEX" | "VIEW", name: string, body: string) {
    const ddl = `CREATE ${kind} ${quoted(name)} ${body}`;

    const [found] = yield* sql<{ name: string; sql: string }>`SELECT name, sql FROM sqlite_master
      WHERE type <> 'trigger' AND name = ${name} COLLATE NOCASE`;

    if (!found) {
      if (!preview) {
        yield* sql.unsafe(ddl);
      }

      return !preview;
    }

    if (found.name !== name) {
      return yield* StorageError.make({
        cause: `Another table's name differs from ${name} only by case`,
      });
    }

    if (found.sql !== ddl) {
      return yield* StorageError.make({
        cause: `Incompatible SQLite schema for ${name}; use a fresh database`,
      });
    }

    return true;
  }, StorageError.refail);

export type Define = ReturnType<typeof definer>;

/** Commits a body's writes together, and reports what happened to them. */
export const transactions = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, define: Define) {
  // The latest transaction, so a commit whose reply was lost can be looked up.
  yield* define("TABLE", "tb_commit", "(id TEXT NOT NULL)");

  let unknown: StorageError | undefined;

  // A connection can fail after SQLite commits. Report what happened, since a caller
  // that assumes a rollback would write over newer rows.
  const landed = (id: string, cause: SqlError.SqlError) =>
    sql`SELECT id FROM tb_commit WHERE id = ${id}`.pipe(
      Effect.mapBoth({
        onSuccess: (found) => found.length > 0,
        onFailure: () => {
          unknown = StorageError.make({ cause });
          return unknown;
        },
      }),
    );

  return Effect.fnUntraced(function* <A, E, R>(body: Effect.Effect<A, E, R>) {
    // An unknown outcome leaves callers unsure which rows are current, so nothing more
    // may be written until the file reopens.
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
        }).pipe(StorageError.refail),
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

          return yield* StorageError.make({ cause: error });
        }),
      ),
    );
  });
});
