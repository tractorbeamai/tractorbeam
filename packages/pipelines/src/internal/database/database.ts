import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

import type { Frame, InvalidCursor, Snapshot } from "../engine.ts";
import type { Change, Fields, Query, View } from "../query/query.ts";

export class DatabaseError extends Schema.TaggedError<DatabaseError>(
  "@tractorbeam/pipelines/internal/database/DatabaseError",
)("DatabaseError", { cause: Schema.Defect() }) {
  static refail<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, DatabaseError, R> {
    return Effect.mapError(effect, (cause) =>
      Schema.is(DatabaseError)(cause) ? cause : DatabaseError.make({ cause }),
    );
  }
}

// A view's query can't be computed from the stored rows, such as after an
// overflow. The database itself still works.
export class ViewError extends Schema.TaggedError<ViewError>(
  "@tractorbeam/pipelines/internal/database/ViewError",
)("ViewError", { view: Schema.String, cause: Schema.Defect() }) {}

// The database keeps the encoded side of each schema, so transformations round-trip
// on read. The key names a row. Rows have no order.
export interface Table<A> {
  readonly id: string;
  readonly schema: Schema.Schema<A>;
  key(row: A): string;
}

export function table<const N extends string, F extends Fields>(
  id: N,
  schema: Schema.Struct<F>,
  options: Pick<Table<Schema.Struct.Type<F>>, "key">,
) {
  return { kind: "table" as const, id, schema, ...options };
}

export type Reads = {
  readonly get: <A>(table: Table<A>, key: string) => Effect.Effect<A | undefined, DatabaseError>;
  // Current rows, including this transaction's writes. They come in
  // ascending order of the given numeric columns.
  readonly rows: <A>(
    source: View<A> | (Query<Fields> & { readonly schema: Schema.Schema<A> }),
    ...order: readonly (keyof A & string)[]
  ) => Effect.Effect<readonly A[], DatabaseError | ViewError>;
};

// Transaction reads include its own writes, as the database will return them. A row
// its table can't encode is a SchemaError, so callers can tell bad data from an
// unavailable database.
export class Transaction extends Context.Service<
  Transaction,
  Reads & {
    // Writes one row under its key and returns it as a later read will.
    readonly put: <A>(
      table: Table<A>,
      row: A,
    ) => Effect.Effect<A, DatabaseError | Schema.SchemaError>;
    readonly delete: <A>(table: Table<A>, key: string) => Effect.Effect<void, DatabaseError>;
    // How the rows of a view that keeps every version differ from before the
    // transaction. Replacing one copy of a duplicated row removes just that copy.
    readonly changes: <A>(
      view: View<A>,
    ) => Effect.Effect<readonly Change<A>[], DatabaseError | ViewError>;
  }
>()("@tractorbeam/pipelines/internal/database/database/Transaction") {}

export class Database extends Context.Service<
  Database,
  Reads & {
    // Fails if the database already holds a table with other columns.
    readonly defineTable: (table: Table<any>) => Effect.Effect<void, DatabaseError>;
    // Define views after their sources. A write to any listed table invalidates the view,
    // except that one keeping only its latest rows depends on just the tables it reads.
    readonly defineView: (
      view: View<unknown>,
      tables: readonly Table<any>[],
    ) => Effect.Effect<void, DatabaseError>;
    // Commits the writes together with the views they change.
    readonly transaction: <A, E>(
      body: Effect.Effect<A, E, Transaction>,
    ) => Effect.Effect<A, E | DatabaseError | ViewError>;
    // The rows of a view that keeps every version, with a cursor, then its net changes
    // after that cursor.
    readonly snapshot: <A>(view: View<A>) => Effect.Effect<Snapshot<A>, DatabaseError>;
    readonly subscribe: <A>(
      view: View<A>,
      after: string,
    ) => Stream.Stream<Frame<A>, DatabaseError | InvalidCursor>;
  }
>()("@tractorbeam/pipelines/internal/database/database") {}
