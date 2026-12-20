import type { Frame, InvalidFrontier, Snapshot } from "@tractorbeam/sdk/PipelineEngine";
import type { Fields, Query } from "@tractorbeam/sdk/Query";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

// Storage for the snapshot interpreter. Other PipelineEngines can lower the
// graph directly to their native operators without implementing this service.
export class DatabaseError extends Schema.TaggedError<DatabaseError>(
  "@tractorbeam/engine-local/internal/database/DatabaseError",
)("DatabaseError", { cause: Schema.Defect() }) {
  static refail<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, DatabaseError, R> {
    return Effect.mapError(effect, (cause) => DatabaseError.make({ cause }));
  }
}

// Another commit invalidated this transaction's reads.
export class SerializationError extends Schema.TaggedError<SerializationError>(
  "@tractorbeam/engine-local/internal/database/SerializationError",
)("SerializationError", {}) {}

export type Failure = DatabaseError | SerializationError;

// A stored relation. Storage encodes its rows with the schema's JSON codec, so
// a schema with transformations stores its encoded side. Storage provides no
// services, so the schema must not need any.
export interface Table<A> {
  readonly id: string;
  readonly schema: Schema.Schema<A>;
}

// Read current rows, including this transaction's own writes. Admission
// requires authoritative reads. Never dispatch a Fn while resolving a query.
// A query names its inputs, so collect and first take their tables.
export class Transaction extends Context.Service<
  Transaction,
  {
    readonly rows: <A>(table: Table<A>) => Effect.Effect<readonly A[], Failure>;
    readonly replace: <A>(table: Table<A>, rows: readonly A[]) => Effect.Effect<void, Failure>;
    readonly insert: <A>(table: Table<A>, row: A) => Effect.Effect<void, Failure>;
    readonly collect: <F extends Fields>(
      query: Query<F>,
      tables: readonly Table<unknown>[],
    ) => Effect.Effect<readonly Schema.Struct.Type<F>[], Failure | Schema.SchemaError>;
    // Any matching witness suffices. Relations have no implicit order.
    readonly first: <F extends Fields>(
      query: Query<F>,
      tables: readonly Table<unknown>[],
    ) => Effect.Effect<Option.Option<Schema.Struct.Type<F>>, Failure | Schema.SchemaError>;
  }
>()("@tractorbeam/engine-local/internal/database/Transaction") {}

// A table a query can read and a transaction can append to.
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

// TODO: Bind to #3355 Connection.commit. Supply Transaction for this body only,
// abort on failure or interruption, and return success only after commit.
export class Database extends Context.Service<
  Database,
  {
    readonly commit: <A, E>(
      body: Effect.Effect<A, E, Transaction>,
    ) => Effect.Effect<A, E | Failure>;
    readonly snapshot: <A>(table: Table<A>) => Effect.Effect<Snapshot<A>, Failure>;
    // Each frame is a net delta. Intermediate insertions and retractions can cancel.
    // TODO: Round-trip #3355's full ReadPoint, including the refresh bound.
    readonly subscribe: <A>(
      table: Table<A>,
      after: string,
    ) => Stream.Stream<Frame<A>, Failure | InvalidFrontier>;
  }
>()("@tractorbeam/engine-local/internal/database") {}

export function transaction<A, E>(body: Effect.Effect<A, E, Transaction>) {
  return Effect.flatMap(Database, (db) => db.commit(body));
}
