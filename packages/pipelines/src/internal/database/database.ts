import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

import type { Change, Fields, KeyParts, Query } from "../query.ts";
import type { Frame, InvalidCursor, Snapshot } from "../snapshot.ts";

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

// What a name in a query refers to. A name without a source is a defined table.
export type Source =
  // A query over defined tables.
  | Query<any>
  | View<any>
  // Rows from outside the database.
  | { readonly schema: Schema.Schema<any>; readonly values: readonly unknown[] }
  // Every row of each source, with duplicates. The schema names their shared columns.
  | { readonly schema: Schema.Schema<any>; readonly union: readonly Source[] }
  // One row for each `key` among the views: the first one listed, taking the views in turn.
  // A view lists its rows here in the order that `rows` and `changes` return them.
  | { readonly schema: Schema.Schema<any>; readonly first: readonly View<any>[] }
  // Each distinct `id` among the seeds, and every one that a chain of edges leads to.
  | { readonly seeds: Source; readonly edges: Source };

// What a call in a query reads: at most one value for each key.
export type Lookup = {
  readonly key: KeyParts;
  readonly recorded: Query<{ key: Schema.Schema<string>; value: Schema.Schema<any> }>;
  // The keys whose value, or lack of one, is final. A row that reads any other
  // key without a value waits.
  readonly settled: Query<{ key: Schema.Schema<string> }>;
};

export interface View<A> {
  readonly id: string;
  readonly schema: Schema.Schema<A>;
  readonly query: Query<Fields>;
  readonly sources: ReadonlyMap<string, Source>;
  readonly lookups: ReadonlyMap<string, Lookup>;
  // Which versions of a defined view the database keeps. Every transaction that writes
  // to a table defined together with the view makes a new one. With `every`, a cursor can
  // name a version, and the view has no rows before the first. With `latest`, many reads
  // share one computation. A view that keeps none is computed when read.
  readonly keeps: "none" | "latest" | "every";
}

export function view<F extends Fields>(
  id: string,
  query: Query<F>,
  { sources = new Map(), lookups = new Map(), keeps = "none" }: Partial<View<unknown>> = {},
): View<Schema.Struct.Type<F>> {
  return { id, schema: Schema.toType(query.schema), query, sources, lookups, keeps };
}

// A source under a name that queries can read.
export type Relation<F extends Fields, S extends Source = Source> = {
  readonly kind: "view";
  readonly id: string;
  readonly schema: Schema.Struct<F>;
  readonly source: S;
};

export const relation = <F extends Fields, S extends Source>(
  id: string,
  schema: Schema.Struct<F>,
  source: S,
): Relation<F, S> => ({ kind: "view", id, schema, source });

export const sourcesOf = (...relations: readonly Relation<any>[]): ReadonlyMap<string, Source> =>
  new Map(relations.map(({ id, source }) => [id, source]));

// A relation computed by a query over others.
export const derive = <F extends Fields>(
  id: string,
  query: Query<F>,
  ...reads: readonly Relation<any>[]
) => relation(id, query.schema, view(id, query, { sources: sourcesOf(...reads) }));

const At = Schema.Struct({ at: Schema.Finite });

/**
 * One number, such as the time, as a row that a query compares with. A literal would
 * make the database compile the query again for each value.
 */
export const bound = (at: number) => relation("bound", At, { schema: At, values: [{ at }] });

export type Reads = {
  readonly get: <A>(table: Table<A>, key: string) => Effect.Effect<A | undefined, DatabaseError>;
  // Reads defined tables and never dispatches a function.
  readonly query: <F extends Fields>(
    query: Query<F>,
  ) => Effect.Effect<readonly Schema.Struct.Type<F>[], DatabaseError>;
  // A view's current rows, including this transaction's writes. They come in
  // ascending order of the given numeric columns.
  readonly rows: <A>(
    view: View<A>,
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
    // Creates the tables and installs the views over them, each after those it reads.
    // Fails if the database already holds a table with other columns.
    readonly define: (
      ...definitions: readonly (Table<any> | View<any>)[]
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
