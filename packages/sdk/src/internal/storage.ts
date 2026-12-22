import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { difference, evaluate, inputs } from "./evaluate.ts";
import { type Frame, InvalidCursor, type Snapshot } from "./pipelineEngine.ts";
import type { Change, Fields, Query } from "./query.ts";

export class DatabaseError extends Schema.TaggedError<DatabaseError>(
  "@tractorbeam/sdk/internal/storage/DatabaseError",
)("DatabaseError", { cause: Schema.Defect() }) {
  static refail<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, DatabaseError, R> {
    return Effect.mapError(effect, (cause) => DatabaseError.make({ cause }));
  }
}

// Storage keeps the encoded side of each schema, so transformations round-trip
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

// The rows the engine computed for a query. Storage keeps every version so that
// a cursor can name one.
export interface View<A> {
  readonly id: string;
  readonly schema: Schema.Schema<A>;
}

type Reads = {
  readonly get: <A>(table: Table<A>, key: string) => Effect.Effect<A | undefined, DatabaseError>;
  // Reads defined tables and never dispatches a function.
  readonly query: <F extends Fields>(
    query: Query<F>,
  ) => Effect.Effect<readonly Schema.Struct.Type<F>[], DatabaseError>;
};

// Transaction reads include its own writes, as storage will return them. A row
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
    // TODO: Remove both once the database maintains views itself.
    readonly rows: <A>(view: View<A>) => Effect.Effect<readonly A[], DatabaseError>;
    readonly publish: <A>(
      view: View<A>,
      rows: readonly A[],
    ) => Effect.Effect<readonly A[], DatabaseError | Schema.SchemaError>;
  }
>()("@tractorbeam/sdk/internal/storage/Transaction") {}

export class Storage extends Context.Service<
  Storage,
  Reads & {
    // Creates the tables. Fails if storage already holds one with other columns.
    readonly define: (...tables: readonly Table<any>[]) => Effect.Effect<void, DatabaseError>;
    readonly transaction: <A, E>(
      body: Effect.Effect<A, E, Transaction>,
    ) => Effect.Effect<A, E | DatabaseError>;
    readonly snapshot: <A>(view: View<A>) => Effect.Effect<Snapshot<A>, DatabaseError>;
    readonly subscribe: <A>(
      view: View<A>,
      after: string,
    ) => Stream.Stream<Frame<A>, DatabaseError | InvalidCursor>;
  }
>()("@tractorbeam/sdk/internal/storage") {}

export function transaction<A, E>(body: Effect.Effect<A, E, Transaction>) {
  return Effect.flatMap(Storage, (db) => db.transaction(body));
}

const Cursor = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Int]));
const decodeCursor = Schema.decodeUnknownEffect(Cursor);

const encodeCursor = (relation: string, revision: number) =>
  Schema.encodeEffect(Cursor)([relation, revision]).pipe(DatabaseError.refail);

export type Version = { revision: number; payload: string };

// What each store supplies. A payload is one row as JSON.
export type Store = {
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
  store: Store,
  transact: <A, E>(
    body: (store: Store) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | DatabaseError>,
) {
  const tables = new Map<string, Table<unknown>>();

  const decode = <A>(schema: Schema.Schema<A>, payload: string) =>
    Schema.decodeEffect(codec(schema))(payload).pipe(DatabaseError.refail);

  const load = Effect.fnUntraced(function* <A>(from: Store, view: View<A>, revision?: number) {
    const record = yield* from.version(view.id, revision);

    return {
      revision: record?.revision ?? 0,
      rows: record ? yield* decode(Schema.Array(view.schema), record.payload) : [],
    };
  });

  const reads = (from: Store): Reads => ({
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

        const payloads = yield* from.scan(id);
        const decodeRow = Schema.decodeEffect(codec(table.schema));

        const rows = yield* Effect.forEach(payloads, (payload) => decodeRow(payload), {
          concurrency: 1,
        }).pipe(DatabaseError.refail);

        sources.set(id, rows);
      }

      return yield* Effect.try({
        try: () =>
          evaluate(query, sources, () => {
            throw new Error("Storage queries require recorded function results");
          }) as Schema.Struct.Type<F>[],
        catch: (cause) => DatabaseError.make({ cause }),
      });
    }),
  });

  const write = (to: Store) =>
    Transaction.of({
      ...reads(to),
      put: Effect.fnUntraced(function* (table, row) {
        const payload = yield* Schema.encodeEffect(codec(table.schema))(row);
        // JSON has no undefined, so where a schema also allows null, an
        // undefined value reads back as null.
        const saved = yield* Schema.decodeEffect(codec(table.schema))(payload);
        yield* to.put(table.id, table.key(saved), payload);
        return saved;
      }),
      delete: (table, key) => to.delete(table.id, key),
      rows: (view) => Effect.map(load(to, view), ({ rows }) => rows),
      publish: Effect.fnUntraced(function* (view, rows) {
        const versions = view.schema.pipe(Schema.Array, codec);
        const payload = yield* Schema.encodeEffect(versions)(rows);
        const saved = yield* Schema.decodeEffect(versions)(payload);
        yield* to.publish(view.id, payload);
        return saved;
      }),
    });

  return Storage.of({
    ...reads(store),
    define: Effect.fnUntraced(function* (...definitions) {
      for (const table of definitions) {
        yield* store.create(table);
        tables.set(table.id, table);
      }
    }),
    transaction: (body) => transact((tx) => Effect.provideService(body, Transaction, write(tx))),
    snapshot: (view) =>
      Effect.flatMap(load(store, view), (data) =>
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

          const start = yield* load(store, view, revision);

          if (start.revision !== revision) {
            return yield* InvalidCursor.make();
          }

          // TODO: Explore Reactivity.stream keyed by relation instead of polling.
          // SqlClient already defers invalidations until commit. Polling stays
          // necessary only while another process can write the same storage.
          return Stream.unfold(start, (previous) =>
            Effect.gen(function* () {
              const current = yield* load(store, view).pipe(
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

type Relation = {
  rows: Map<string, string>;
  versions: Version[];
};

function memoryStore(
  read: (name: string) => Relation | undefined,
  write: (name: string) => Relation,
): Store {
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

export const layerMemory = Layer.sync(Storage, () => {
  const relations = new Map<string, Relation>();

  const store = memoryStore(
    (name) => relations.get(name),
    () => {
      throw new Error("Writes need a transaction");
    },
  );

  // A transaction writes to its own copies, which replace the originals at the end.
  return make(store, (body) =>
    Effect.suspend(() => {
      const written = new Map<string, Relation>();
      const read = (name: string) => written.get(name) ?? relations.get(name);

      const draft = memoryStore(read, (name) => {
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
