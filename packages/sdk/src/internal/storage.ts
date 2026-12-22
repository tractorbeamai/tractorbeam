import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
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

// Store the encoded side of each schema so transformations round-trip on read.
export interface Table<A> {
  readonly id: string;
  readonly schema: Schema.Schema<A>;
}

// Transaction reads include staged writes, as storage will return them, and
// never dispatch a function. A row its table can't encode is a SchemaError, so
// callers can tell bad data from an unavailable database.
export class Transaction extends Context.Service<
  Transaction,
  {
    readonly rows: <A>(table: Table<A>) => Effect.Effect<readonly A[], DatabaseError>;
    readonly replace: <A>(
      table: Table<A>,
      rows: readonly A[],
    ) => Effect.Effect<void, Schema.SchemaError>;
    readonly insert: <A>(
      table: Table<A>,
      row: A,
    ) => Effect.Effect<void, DatabaseError | Schema.SchemaError>;
    readonly collect: <F extends Fields>(
      query: Query<F>,
      tables: readonly Table<unknown>[],
    ) => Effect.Effect<readonly Schema.Struct.Type<F>[], DatabaseError | Schema.SchemaError>;
    readonly first: <F extends Fields>(
      query: Query<F>,
      tables: readonly Table<unknown>[],
    ) => Effect.Effect<Option.Option<Schema.Struct.Type<F>>, DatabaseError | Schema.SchemaError>;
  }
>()("@tractorbeam/sdk/internal/storage/Transaction") {}

export function table<const N extends string, F extends Fields>(id: N, schema: Schema.Struct<F>) {
  const self = {
    kind: "table" as const,
    id,
    schema,
    insert: (row: Schema.Struct.Type<F>) =>
      Effect.flatMap(Transaction, (tx) => tx.insert(self, row)),
  };

  return self;
}

export class Storage extends Context.Service<
  Storage,
  {
    readonly commit: <A, E>(
      body: Effect.Effect<A, E, Transaction>,
    ) => Effect.Effect<A, E | DatabaseError>;
    readonly rows: <A>(table: Table<A>) => Effect.Effect<readonly A[], DatabaseError>;
    readonly snapshot: <A>(table: Table<A>) => Effect.Effect<Snapshot<A>, DatabaseError>;
    readonly subscribe: <A>(
      table: Table<A>,
      after: string,
    ) => Stream.Stream<Frame<A>, DatabaseError | InvalidCursor>;
  }
>()("@tractorbeam/sdk/internal/storage") {}

export function transaction<A, E>(body: Effect.Effect<A, E, Transaction>) {
  return Effect.flatMap(Storage, (db) => db.commit(body));
}

const failure = (cause: unknown) => DatabaseError.make({ cause });
const Cursor = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Int]));
const decodeCursor = Schema.decodeUnknownEffect(Cursor);

const encodeCursor = (relation: string, revision: number) =>
  Schema.encodeEffect(Cursor)([relation, revision]).pipe(DatabaseError.refail);

export type Version = { revision: number; payload: string };

// Immutable snapshots trade space for simple recovery. No
// notifications are needed to close the gap between a snapshot and a subscription.
// Build each schema's storage codec once, as PersistedQueue caches its queue
// schemas. Tables need no services, which Table's contract states. Stored rows
// never change, so remember each one's encoding: a step then encodes only the
// rows it changed, not the whole table.
type Codec = {
  readonly table: Schema.Codec<readonly unknown[], string>;
  readonly row: Schema.Codec<unknown, string>;
  readonly encoded: WeakMap<object, string>;
};

const codecs = new WeakMap<Schema.Top, Codec>();

function codec<A>({ schema }: Table<A>) {
  let cached = codecs.get(schema);

  if (cached === undefined) {
    const table = schema.pipe(Schema.Array, Schema.toCodecJson, Schema.fromJsonString);
    const row = schema.pipe(Schema.toCodecJson, Schema.fromJsonString);
    cached = { table, row, encoded: new WeakMap() } as unknown as Codec;
    codecs.set(schema, cached);
  }

  return cached;
}

export function make(
  read: (name: string, revision?: number) => Effect.Effect<Version | undefined, DatabaseError>,
  publish: (writes: ReadonlyMap<string, string>) => Effect.Effect<void, DatabaseError>,
) {
  // The last rows decoded from each table. Comparing the payload itself means
  // an entry can't go stale, even when its transaction rolls back.
  const decoded = new Map<string, { payload: string; rows: readonly unknown[] }>();

  const decode = Effect.fnUntraced(function* <A>(table: Table<A>, payload: string) {
    const known = decoded.get(table.id);

    if (known?.payload === payload) {
      return known.rows as readonly A[];
    }

    const rows = yield* Schema.decodeEffect(codec(table).table)(payload);
    decoded.set(table.id, { payload, rows });
    return rows as readonly A[];
  });

  const load = Effect.fnUntraced(function* <A>(table: Table<A>, revision?: number) {
    const record = yield* read(table.id, revision);

    return {
      revision: record?.revision ?? 0,
      rows: record ? yield* decode(table, record.payload).pipe(DatabaseError.refail) : [],
    };
  });

  const latest = <A>(table: Table<A>) => Effect.map(load(table), ({ rows }) => rows);

  // A cursor must never identify a partial transaction, even when the
  // same relation receives several inserts in the body.
  const commit = Effect.fnUntraced(function* <A, E>(body: Effect.Effect<A, E, Transaction>) {
    const staged = new Map<string, { payload: string; rows: readonly unknown[] }>();

    const rows = <R>(table: Table<R>) =>
      Effect.suspend(() => {
        const written = staged.get(table.id);

        return written ? Effect.succeed(written.rows as readonly R[]) : latest(table);
      });

    const replace = Effect.fnUntraced(function* <R>(table: Table<R>, data: readonly R[]) {
      const { row: json, encoded } = codec(table);
      const rows: unknown[] = [];
      const payloads: string[] = [];

      for (const row of data) {
        const object = Predicate.isObjectOrArray(row) ? row : undefined;
        let payload = object && encoded.get(object);
        let saved: unknown = row;

        if (payload === undefined) {
          // JSON has no undefined, so where a schema also allows null, an
          // undefined value reads back as null.
          payload = yield* Schema.encodeEffect(json)(row);
          saved = yield* Schema.decodeEffect(json)(payload);

          if (Predicate.isObjectOrArray(saved)) {
            encoded.set(saved, payload);
          }
        }

        rows.push(saved);
        payloads.push(payload);
      }

      const written = { payload: `[${payloads.join()}]`, rows };
      decoded.set(table.id, written);
      staged.set(table.id, written);
    });

    const collect: Transaction["Service"]["collect"] = (query, tables) =>
      Effect.flatMap(
        Effect.forEach(
          inputs(query),
          (name) => {
            const table = tables.find((t) => t.id === name);

            return table
              ? Effect.map(rows(table), (data) => [name, data] as const)
              : Effect.fail(failure(`Unknown input: ${name}`));
          },
          { concurrency: 1 },
        ),
        (input) =>
          Effect.try({
            try: () =>
              evaluate(query, new Map(input), () => {
                throw new Error("Transaction reads require materialized function results");
              }),
            catch: failure,
          }).pipe(
            Effect.flatMap(
              query.schema.pipe(Schema.toType, Schema.Array, Schema.decodeUnknownEffect),
            ),
          ),
      );

    const tx = Transaction.of({
      rows,
      replace,
      insert: (table, row) => Effect.flatMap(rows(table), (old) => replace(table, [...old, row])),
      collect,
      first: (query, tables) => Effect.map(collect(query, tables), Arr.head),
    });

    const result = yield* Effect.provideService(body, Transaction, tx);

    yield* publish(new Map(Array.from(staged, ([name, { payload }]) => [name, payload])));

    return result;
  });

  return Storage.of({
    commit,
    rows: latest,
    snapshot: (table) =>
      Effect.flatMap(load(table), (data) =>
        Effect.map(encodeCursor(table.id, data.revision), (cursor) => ({
          rows: data.rows,
          cursor,
        })),
      ),
    subscribe: <A>(table: Table<A>, after: string) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const [relation, revision] = yield* decodeCursor(after).pipe(
            Effect.mapError((cause) => InvalidCursor.make({ cause })),
          );

          if (relation !== table.id || revision < 0) {
            return yield* InvalidCursor.make();
          }

          const start = yield* load(table, revision);

          if (start.revision !== revision) {
            return yield* InvalidCursor.make();
          }

          // TODO: Explore Reactivity.stream keyed by relation instead of polling.
          // SqlClient already defers invalidations until commit. Polling stays
          // necessary only while another process can write the same storage.
          return Stream.unfold(start, (previous) =>
            Effect.gen(function* () {
              const current = yield* load(table).pipe(
                Effect.repeat({
                  schedule: Schedule.spaced("25 millis"),
                  until: (latest) => latest.revision !== previous.revision,
                }),
              );

              return [
                {
                  cursor: yield* encodeCursor(table.id, current.revision),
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

export const layerMemory = Layer.sync(Storage, () => {
  const history = new Map<string, Version[]>();
  return make(
    (name, revision) =>
      Effect.sync(() => {
        const versions = history.get(name);
        return versions?.[(revision ?? versions.length) - 1];
      }),
    (writes) =>
      Effect.sync(() => {
        for (const [name, payload] of writes) {
          const versions = history.get(name) ?? [];
          versions.push({ revision: versions.length + 1, payload });
          history.set(name, versions);
        }
      }),
  );
});
