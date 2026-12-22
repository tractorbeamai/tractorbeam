import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { calledFunctions, difference, evaluate, inputs, pending } from "./evaluate.ts";
import { type Frame, InvalidCursor, type Snapshot } from "./pipelineEngine.ts";
import type { Change, Fields, Query } from "./query.ts";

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

// A relation as queries see it: a table with each stored row reshaped.
export type Relation = {
  readonly table: Table<any>;
  readonly row: (stored: any) => unknown;
  // The stored rows it covers, if not all of them.
  readonly where?: (stored: any) => boolean;
};

// What a name in a query refers to. Literal rows stay as they are.
export type Source = Relation | View<any> | readonly unknown[];

// Where a query finds the recorded answers to one function's calls.
export type Answers = {
  readonly table: Table<any>;
  readonly key: (input: unknown) => string;
  // The answer a stored row holds, if it has one yet.
  readonly answer: (stored: any) => { readonly key: string; readonly value: unknown } | undefined;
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

type Reads = {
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

export type Version = { revision: number; payload: string };

// What each backend supplies. A payload is one row as JSON.
export type Backend = {
  readonly create: (table: Table<unknown>) => Effect.Effect<void, DatabaseError>;
  readonly get: (relation: string, key: string) => Effect.Effect<string | undefined, DatabaseError>;
  readonly scan: (relation: string) => Effect.Effect<readonly string[], DatabaseError>;
  readonly put: (
    relation: string,
    key: string,
    payload: string,
  ) => Effect.Effect<void, DatabaseError>;
  readonly delete: (relation: string, key: string) => Effect.Effect<void, DatabaseError>;
  readonly version: (
    relation: string,
    revision?: number,
  ) => Effect.Effect<Version | undefined, DatabaseError>;
  readonly publish: (relation: string, payload: string) => Effect.Effect<void, DatabaseError>;
};

// Tables need no services, which Table's contract states.
const codec = <A>(schema: Schema.Schema<A>) =>
  schema.pipe(Schema.toCodecJson, Schema.fromJsonString) as unknown as Schema.Codec<A, string>;

export function make(
  backend: Backend,
  transact: <A, E>(
    body: (backend: Backend) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | DatabaseError>,
) {
  const tables = new Map<string, Table<unknown>>();
  // The views defined together with each table.
  const installed = new Map<string, readonly View<unknown>[]>();
  const current = new Set<View<unknown>>();

  const decode = <A>(schema: Schema.Schema<A>, payload: string) =>
    Schema.decodeEffect(codec(schema))(payload).pipe(DatabaseError.refail);

  const load = Effect.fnUntraced(function* <A>(from: Backend, view: View<A>, revision?: number) {
    const record = yield* from.version(view.id, revision);

    return {
      revision: record?.revision ?? 0,
      rows: record ? yield* decode(Schema.Array(view.schema), record.payload) : [],
    };
  });

  const scan = Effect.fnUntraced(function* <A>(from: Backend, table: Table<A>) {
    const payloads = yield* from.scan(table.id);
    const decodeRow = Schema.decodeEffect(codec(table.schema));

    return yield* Effect.forEach(payloads, (payload) => decodeRow(payload), {
      concurrency: 1,
    }).pipe(DatabaseError.refail);
  });

  const compute = Effect.fnUntraced(function* (
    from: Backend,
    view: View<unknown>,
  ): Effect.fn.Return<readonly unknown[], DatabaseError | ViewError> {
    const sources = new Map<string, readonly unknown[]>();

    for (const id of inputs(view.query)) {
      const source = view.sources.get(id);

      if (!source) {
        return yield* DatabaseError.make({ cause: `Unknown relation: ${id}` });
      }

      if (!("table" in source)) {
        sources.set(id, "query" in source ? yield* compute(from, source) : source);
        continue;
      }

      const { table, row, where = () => true } = source;
      const stored = yield* scan(from, table);
      sources.set(id, stored.filter(where).map(row));
    }

    const answers = new Map<string, ReadonlyMap<string, unknown>>();

    for (const name of calledFunctions(view.query)) {
      const { table, answer } = view.answers.get(name)!;
      const rows = yield* scan(from, table);

      answers.set(
        name,
        new Map(
          rows.flatMap((row) => {
            const found = answer(row);
            return found ? [[found.key, found.value] as const] : [];
          }),
        ),
      );
    }

    const key = (name: string, input: unknown) => view.answers.get(name)!.key(input);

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

  const reads = (from: Backend, stale: ReadonlySet<View<unknown>> = new Set()): Reads => ({
    rows: <A>(view: View<A>) =>
      current.has(view) && !stale.has(view)
        ? Effect.map(load(from, view), ({ rows }) => rows)
        : (compute(from, view) as Effect.Effect<readonly A[], DatabaseError | ViewError>),
    get: Effect.fnUntraced(function* (table, key) {
      const payload = yield* from.get(table.id, key);

      return payload === undefined ? undefined : yield* decode(table.schema, payload);
    }),
    query: Effect.fnUntraced(function* <F extends Fields>(query: Query<F>) {
      const sources = new Map<string, readonly unknown[]>();

      for (const id of inputs(query)) {
        const table = tables.get(id);

        if (!table) {
          return yield* DatabaseError.make({ cause: `Unknown table: ${id}` });
        }

        const rows = yield* scan(from, table);
        sources.set(id, rows);
      }

      return yield* Effect.try({
        try: () =>
          evaluate(query, sources, () => {
            throw new Error("Database queries require recorded function results");
          }) as Schema.Struct.Type<F>[],
        catch: (cause) => DatabaseError.make({ cause }),
      });
    }),
  });

  const write = (to: Backend, stale: Set<View<unknown>>) => {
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
        yield* to.put(table.id, table.key(saved), payload);
        touch(table.id);
        return saved;
      }),
      delete: (table, key) => {
        touch(table.id);
        return to.delete(table.id, key);
      },
    });
  };

  const refresh = Effect.fnUntraced(function* (to: Backend, stale: ReadonlySet<View<unknown>>) {
    for (const view of stale) {
      const rows = yield* compute(to, view);

      const payload = yield* Schema.encodeEffect(view.schema.pipe(Schema.Array, codec))(rows).pipe(
        DatabaseError.refail,
      );

      yield* to.publish(view.id, payload);
    }
  });

  return Database.of({
    ...reads(backend),
    define: Effect.fnUntraced(function* (...definitions) {
      const views = definitions.filter((definition) => "query" in definition);

      for (const view of views) {
        current.add(view);
      }

      for (const definition of definitions) {
        if (!("query" in definition)) {
          yield* backend.create(definition);
          tables.set(definition.id, definition);
          installed.set(definition.id, views);
        }
      }
    }),
    transaction: <A, E>(body: Effect.Effect<A, E, Transaction>) =>
      transact((tx) => {
        const stale = new Set<View<unknown>>();

        return body.pipe(
          Effect.provideService(Transaction, write(tx, stale)),
          Effect.tap(() => refresh(tx, stale)),
        );
      }),
    snapshot: (view) =>
      Effect.flatMap(load(backend, view), (data) =>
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

          const start = yield* load(backend, view, revision);

          if (start.revision !== revision) {
            return yield* InvalidCursor.make();
          }

          // TODO: Explore Reactivity.stream keyed by relation instead of polling.
          // SqlClient already defers invalidations until commit. Polling stays
          // necessary only while another process can write the same database.
          return Stream.unfold(start, (previous) =>
            Effect.gen(function* () {
              const current = yield* load(backend, view).pipe(
                Effect.repeat({
                  schedule: Schedule.spaced("25 millis"),
                  until: (latest) => latest.revision !== previous.revision,
                }),
              );

              return [
                {
                  cursor: yield* encodeCursor(view.id, current.revision),
                  changes: difference(current.rows, previous.rows) as Change<A>[],
                },
                current,
              ] as const;
            }),
          );
        }),
      ),
  });
}

type Stored = {
  rows: Map<string, string>;
  versions: Version[];
};

function memoryBackend(
  read: (name: string) => Stored | undefined,
  write: (name: string) => Stored,
): Backend {
  return {
    create: () => Effect.void,
    get: (name, key) => Effect.sync(() => read(name)?.rows.get(key)),
    scan: (name) => Effect.sync(() => [...(read(name)?.rows.values() ?? [])]),
    put: (name, key, payload) => Effect.sync(() => write(name).rows.set(key, payload)),
    delete: (name, key) => Effect.sync(() => write(name).rows.delete(key)),
    version: (name, revision) =>
      Effect.sync(() => {
        const versions = read(name)?.versions ?? [];
        return versions[(revision ?? versions.length) - 1];
      }),
    publish: (name, payload) =>
      Effect.sync(() => {
        const { versions } = write(name);
        versions.push({ revision: versions.length + 1, payload });
      }),
  };
}

export const layerMemory = Layer.sync(Database, () => {
  const relations = new Map<string, Stored>();

  const backend = memoryBackend(
    (name) => relations.get(name),
    () => {
      throw new Error("Writes need a transaction");
    },
  );

  // A transaction writes to its own copies, which replace the originals at the end.
  return make(backend, (body) =>
    Effect.suspend(() => {
      const written = new Map<string, Stored>();
      const read = (name: string) => written.get(name) ?? relations.get(name);

      const draft = memoryBackend(read, (name) => {
        const current = read(name);

        const copy = written.get(name) ?? {
          rows: new Map(current?.rows),
          versions: [...(current?.versions ?? [])],
        };

        written.set(name, copy);
        return copy;
      });

      return Effect.tap(body(draft), () =>
        Effect.sync(() => {
          for (const [name, relation] of written) {
            relations.set(name, relation);
          }
        }),
      );
    }),
  );
});
