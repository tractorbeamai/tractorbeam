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
  "@tractorbeam/engine/internal/Database/DatabaseError",
)("DatabaseError", { cause: Schema.Defect() }) {
  static refail<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, DatabaseError, R> {
    return Effect.mapError(effect, (cause) => DatabaseError.make({ cause }));
  }
}

// Another commit invalidated this transaction's reads.
export class SerializationFailure extends Schema.TaggedError<SerializationFailure>(
  "@tractorbeam/engine/internal/Database/SerializationFailure",
)("SerializationFailure", {}) {}

export type Failure = DatabaseError | SerializationFailure;

// Read current rows, including this transaction's own writes. Admission
// requires authoritative reads. Never dispatch a Fn while resolving a query.
export class Transaction extends Context.Service<
  Transaction,
  {
    readonly rows: (table: string) => Effect.Effect<readonly unknown[], Failure>;
    readonly replace: (table: string, rows: readonly unknown[]) => Effect.Effect<void, Failure>;
    readonly collect: <F extends Fields>(
      query: Query<F>,
    ) => Effect.Effect<readonly Schema.Struct.Type<F>[], Failure | Schema.SchemaError>;
    // Any matching witness suffices. Relations have no implicit order.
    readonly first: <F extends Fields>(
      query: Query<F>,
    ) => Effect.Effect<Option.Option<Schema.Struct.Type<F>>, Failure | Schema.SchemaError>;
    readonly insert: (table: string, row: unknown) => Effect.Effect<void, Failure>;
  }
>()("@tractorbeam/engine/internal/Database/Transaction") {}

export function table<const N extends string, F extends Fields>(id: N, schema: Schema.Struct<F>) {
  return {
    kind: "table" as const,
    id,
    schema,
    insert: (row: Schema.Struct.Type<F>) => Effect.flatMap(Transaction, (tx) => tx.insert(id, row)),
  };
}

// TODO: Bind to #3355 Connection.commit. Supply Transaction for this body only,
// abort on failure or interruption, and return success only after commit.
export class Database extends Context.Service<
  Database,
  {
    readonly commit: <A, E>(
      body: Effect.Effect<A, E, Transaction>,
    ) => Effect.Effect<A, E | Failure>;
    readonly snapshot: (relation: string) => Effect.Effect<Snapshot<unknown>, Failure>;
    // Each frame is a net delta. Intermediate insertions and retractions can cancel.
    // TODO: Round-trip #3355's full ReadPoint, including the refresh bound.
    readonly subscribe: (
      relation: string,
      after: string,
    ) => Stream.Stream<Frame<unknown>, Failure | InvalidFrontier>;
  }
>()("@tractorbeam/engine/internal/Database") {}

export function transaction<A, E>(body: Effect.Effect<A, E, Transaction>) {
  return Effect.flatMap(Database, (db) => db.commit(body));
}
