import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { calledFunctions, difference, evaluate, inputs, pending } from "./evaluate.ts";
import type { KeyParts } from "./fn.ts";
import { type Frame, InvalidCursor, type Snapshot } from "./pipelineEngine.ts";
import { type Change, type Fields, Plan, type Query } from "./query.ts";
import { encode, project } from "./value.ts";

export class DatabaseError extends Schema.TaggedError<DatabaseError>(
  "@tractorbeam/sdk/internal/database/DatabaseError",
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
  "@tractorbeam/sdk/internal/database/ViewError",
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

// What a name in a query refers to: a query over defined tables, another view,
// or rows copied earlier.
export type Source =
  | Query<any>
  | View<any>
  | { readonly schema: Schema.Schema<any>; readonly copied: readonly unknown[] };

// Where a query finds the recorded answers to one function's calls.
export type Answers = {
  readonly key: KeyParts;
  // One row for each call that has an answer.
  readonly recorded: Query<{ key: Schema.Schema<string>; value: Schema.Schema<any> }>;
};

// A query that the database keeps current. Every transaction that writes to a table
// defined together with the view adds a version, so that a cursor can name one.
// The view has no rows before the first.
export interface View<A> {
  readonly id: string;
  readonly schema: Schema.Schema<A>;
  readonly query: Query<Fields>;
  readonly sources: ReadonlyMap<string, Source>;
  readonly answers: ReadonlyMap<string, Answers>;
}

export type Reads = {
  // The key under which `recorded` holds the answer to a call with this input.
  readonly memoKey: (
    answers: Answers,
    input: unknown,
    schema: Schema.Schema<any>,
  ) => Effect.Effect<string, DatabaseError | Schema.SchemaError>;
  readonly get: <A>(table: Table<A>, key: string) => Effect.Effect<A | undefined, DatabaseError>;
  // Reads defined tables and never dispatches a function.
  readonly query: <F extends Fields>(
    query: Query<F>,
  ) => Effect.Effect<readonly Schema.Struct.Type<F>[], DatabaseError>;
  // A view's current rows, including this transaction's writes. An installed
  // view's rows read as stored, and any other's as its query computes them.
  readonly rows: <A>(view: View<A>) => Effect.Effect<readonly A[], DatabaseError | ViewError>;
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
  }
>()("@tractorbeam/sdk/internal/database/Transaction") {}

export class Database extends Context.Service<
  Database,
  Reads & {
    // Creates the tables and installs the views over them. Fails if the database
    // already holds a table with other columns.
    readonly define: (
      ...definitions: readonly (Table<any> | View<any>)[]
    ) => Effect.Effect<void, DatabaseError>;
    // Commits the writes together with the views they change.
    readonly transaction: <A, E>(
      body: Effect.Effect<A, E, Transaction>,
    ) => Effect.Effect<A, E | DatabaseError | ViewError>;
    readonly snapshot: <A>(view: View<A>) => Effect.Effect<Snapshot<A>, DatabaseError>;
    readonly subscribe: <A>(
      view: View<A>,
      after: string,
    ) => Stream.Stream<Frame<A>, DatabaseError | InvalidCursor>;
  }
>()("@tractorbeam/sdk/internal/database") {}

export function transaction<A, E>(body: Effect.Effect<A, E, Transaction>) {
  return Effect.flatMap(Database, (db) => db.transaction(body));
}

const Cursor = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Int]));
const decodeCursor = Schema.decodeUnknownEffect(Cursor);

const encodeCursor = (relation: string, revision: number) =>
  Schema.encodeEffect(Cursor)([relation, revision]).pipe(DatabaseError.refail);

// Tables need no services, which Table's contract states.
export const codec = <A>(schema: Schema.Schema<A>) =>
  schema.pipe(Schema.toCodecJson, Schema.fromJsonString) as unknown as Schema.Codec<A, string>;

const memoKey = ({ prefix, fields }: KeyParts, input: unknown) =>
  encode([...prefix, ...(fields ? project(input, fields) : [input])]);

type Load = <A>(
  view: View<A>,
  revision?: number,
) => Effect.Effect<{ readonly revision: number; readonly rows: readonly A[] }, DatabaseError>;

// Reads a view's stored versions, which every database keeps. A transaction
// invalidates the views it may have changed by ID.
export function feeds(
  reactivity: Reactivity.Reactivity,
  load: Load,
): Pick<Database["Service"], "snapshot" | "subscribe"> {
  return {
    snapshot: (view) =>
      Effect.flatMap(load(view), (data) =>
        Effect.map(encodeCursor(view.id, data.revision), (cursor) => ({
          rows: data.rows,
          cursor,
        })),
      ),
    subscribe: <A>(view: View<A>, after: string) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const [relation, revision] = yield* decodeCursor(after).pipe(
            Effect.mapError((cause) => InvalidCursor.make({ cause })),
          );

          if (relation !== view.id || revision < 0) {
            return yield* InvalidCursor.make();
          }

          const start = yield* load(view, revision);

          if (start.revision !== revision) {
            return yield* InvalidCursor.make();
          }

          // Load a version only when the subscriber asks for more, so a slow one
          // skips to the latest instead of queueing every version.
          return reactivity.stream([view.id], Effect.void).pipe(
            Stream.mapAccumEffect(
              () => start,
              Effect.fnUntraced(function* (previous) {
                const current = yield* load(view);

                if (current.revision === previous.revision) {
                  return [previous, []] as const;
                }

                const cursor = yield* encodeCursor(view.id, current.revision);
                const changes = difference(current.rows, previous.rows) as Change<A>[];
                return [current, [{ cursor, changes }]] as const;
              }),
            ),
          );
        }),
      ),
  };
}

// One table's rows by key, or one view's versions, as JSON.
type Stored = {
  readonly rows: Map<string, string>;
  readonly versions: string[];
};

type State = Map<string, Stored>;

const makeMemory = Effect.gen(function* () {
  const reactivity = yield* Reactivity.make;
  const committed = yield* SynchronizedRef.make<State>(new Map());
  const tables = new Map<string, Table<unknown>>();
  // The views defined together with each table.
  const installed = new Map<string, readonly View<unknown>[]>();
  const current = new Set<View<unknown>>();

  const decode = <A>(schema: Schema.Schema<A>, payload: string) =>
    Schema.decodeEffect(codec(schema))(payload).pipe(DatabaseError.refail);

  const load = Effect.fnUntraced(function* <A>(from: State, view: View<A>, revision?: number) {
    const { versions } = from.get(view.id)!;
    const at = revision ?? versions.length;
    const payload = versions[at - 1];

    return payload === undefined
      ? { revision: 0, rows: [] }
      : { revision: at, rows: yield* decode(Schema.Array(view.schema), payload) };
  });

  const query = Effect.fnUntraced(function* <F extends Fields>(from: State, query: Query<F>) {
    const sources = new Map<string, readonly unknown[]>();

    for (const id of inputs(query)) {
      const table = tables.get(id);

      if (!table) {
        return yield* DatabaseError.make({ cause: `Unknown table: ${id}` });
      }

      const decodeRow = Schema.decodeEffect(codec(table.schema));

      const rows = yield* Effect.forEach(
        from.get(id)!.rows.values(),
        (payload) => decodeRow(payload),
        { concurrency: 1 },
      ).pipe(DatabaseError.refail);

      sources.set(id, rows);
    }

    return yield* Effect.try({
      try: () =>
        evaluate(query, sources, () => {
          throw new Error("Database queries require recorded function results");
        }) as Schema.Struct.Type<F>[],
      catch: (cause) => DatabaseError.make({ cause }),
    });
  });

  const compute = Effect.fnUntraced(function* (
    from: State,
    view: View<unknown>,
  ): Effect.fn.Return<readonly unknown[], DatabaseError | ViewError> {
    const sources = new Map<string, readonly unknown[]>();

    for (const id of inputs(view.query)) {
      const source = view.sources.get(id);

      if (!source) {
        return yield* DatabaseError.make({ cause: `Unknown relation: ${id}` });
      }

      if (Plan in source) {
        const rows = yield* query(from, source);
        sources.set(id, rows);
      } else {
        sources.set(id, "query" in source ? yield* compute(from, source) : source.copied);
      }
    }

    const answers = new Map<string, ReadonlyMap<string, unknown>>();

    for (const name of calledFunctions(view.query)) {
      const rows = yield* query(from, view.answers.get(name)!.recorded);
      answers.set(name, new Map(rows.map(({ key, value }) => [key, value])));
    }

    const key = (name: string, input: unknown) => memoKey(view.answers.get(name)!.key, input);

    const lookup = (name: string, input: unknown) => {
      const recorded = answers.get(name)!;
      const id = key(name, input);
      return recorded.has(id) ? recorded.get(id) : pending;
    };

    const rows = yield* Effect.try({
      try: () => evaluate(view.query, sources, lookup, key),
      catch: (cause) => ViewError.make({ view: view.id, cause }),
    });

    if (!current.has(view)) {
      return rows;
    }

    // Another view must read these rows as the database will return them.
    const stored = view.schema.pipe(Schema.Array, codec);

    return yield* Schema.encodeEffect(stored)(rows).pipe(
      Effect.flatMap(Schema.decodeEffect(stored)),
      Effect.mapError((cause) => ViewError.make({ view: view.id, cause })),
    );
  });

  const reads = (from: State, stale: ReadonlySet<View<unknown>> = new Set()): Reads => ({
    rows: <A>(view: View<A>) =>
      current.has(view) && !stale.has(view)
        ? Effect.map(load(from, view), ({ rows }) => rows)
        : (compute(from, view) as Effect.Effect<readonly A[], DatabaseError | ViewError>),
    get: Effect.fnUntraced(function* (table, key) {
      const payload = from.get(table.id)?.rows.get(key);

      return payload === undefined ? undefined : yield* decode(table.schema, payload);
    }),
    query: (statement) => query(from, statement),
    memoKey: ({ key }, input) =>
      Effect.try({
        try: () => memoKey(key, input),
        catch: (cause) => DatabaseError.make({ cause }),
      }),
  });

  const write = (to: State, stale: Set<View<unknown>>) => {
    const touch = (table: string) => {
      for (const view of installed.get(table) ?? []) {
        stale.add(view);
      }
    };

    return Transaction.of({
      ...reads(to, stale),
      put: Effect.fnUntraced(function* (table, row) {
        const payload = yield* Schema.encodeEffect(codec(table.schema))(row);
        // JSON has no undefined, so where a schema also allows null, an
        // undefined value reads back as null.
        const saved = yield* Schema.decodeEffect(codec(table.schema))(payload);
        to.get(table.id)!.rows.set(table.key(saved), payload);
        touch(table.id);
        return saved;
      }),
      delete: (table, key) =>
        Effect.sync(() => {
          to.get(table.id)!.rows.delete(key);
          touch(table.id);
        }),
    });
  };

  const refresh = Effect.fnUntraced(function* (to: State, stale: ReadonlySet<View<unknown>>) {
    for (const view of stale) {
      const rows = yield* compute(to, view);

      const payload = yield* Schema.encodeEffect(view.schema.pipe(Schema.Array, codec))(rows).pipe(
        DatabaseError.refail,
      );

      to.get(view.id)!.versions.push(payload);
    }
  });

  // Each call reads the state of its own time.
  const latest = <A, E>(use: (state: State) => Effect.Effect<A, E>) =>
    Effect.flatMap(SynchronizedRef.get(committed), use);

  return Database.of({
    get: (table, key) => latest((state) => reads(state).get(table, key)),
    query: (statement) => latest((state) => reads(state).query(statement)),
    rows: (view) => latest((state) => reads(state).rows(view)),
    memoKey: (...args) => latest((state) => reads(state).memoKey(...args)),
    ...feeds(reactivity, (view, revision) => latest((state) => load(state, view, revision))),
    define: (...definitions) =>
      SynchronizedRef.update(committed, (state) => {
        const next: State = new Map(state);
        const views = definitions.filter((definition) => "query" in definition);

        for (const definition of definitions) {
          if (!next.has(definition.id)) {
            next.set(definition.id, { rows: new Map(), versions: [] });
          }

          if ("query" in definition) {
            current.add(definition);
          } else {
            tables.set(definition.id, definition);
            installed.set(definition.id, views);
          }
        }

        return next;
      }),
    // One transaction runs at a time. It writes to its own copy, which replaces the
    // original at the end.
    transaction: <A, E>(body: Effect.Effect<A, E, Transaction>) =>
      Effect.suspend(() => {
        const stale = new Set<View<unknown>>();

        return SynchronizedRef.modifyEffect(committed, (state) => {
          const draft: State = new Map(
            Array.from(state, ([id, { rows, versions }]) => [
              id,
              { rows: new Map(rows), versions: [...versions] },
            ]),
          );

          return body.pipe(
            Effect.provideService(Transaction, write(draft, stale)),
            Effect.tap(() => refresh(draft, stale)),
            Effect.map((value) => [value, draft] as const),
          );
        }).pipe(
          Effect.ensuring(
            Effect.suspend(() => reactivity.invalidate(Array.from(stale, ({ id }) => id))),
          ),
        );
      }),
  });
});

export const layerMemory = Layer.effect(Database, makeMemory);
