import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

import type { Fields, Query } from "../Query.ts";
import type { ZSet } from "../ZSet.ts";

export type Frame<A> = { readonly frontier: string; readonly rows: ZSet<A> };
export type InvalidFrontier = { readonly _tag: "InvalidFrontier" };
export type Failure =
  | { readonly _tag: "DatabaseError"; readonly cause: unknown }
  | { readonly _tag: "SerializationFailure" };

// Read consolidated state, including this transaction's own writes. Admission
// requires authoritative reads. Never dispatch a Fn while resolving a query.
export class Transaction extends Context.Service<
  Transaction,
  {
    readonly rows: (table: string) => Effect.Effect<ZSet<unknown>, Failure>;
    readonly replace: (table: string, rows: ZSet<unknown>) => Effect.Effect<void, Failure>;
    readonly query: (query: Query<Fields>) => Effect.Effect<ZSet<unknown>, Failure>;
    readonly insert: (table: string, row: unknown) => Effect.Effect<void, Failure>;
  }
>()("tractorbeam-effect-draft/internal/Database/Transaction") {}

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
    readonly snapshot: (relation: string) => Effect.Effect<Frame<unknown>, Failure>;
    // Each frame is a net delta. Intermediate insertions and retractions can cancel.
    // TODO: Round-trip #3355's full ReadPoint, including the refresh bound.
    readonly subscribe: (
      relation: string,
      after: string,
    ) => Stream.Stream<Frame<unknown>, Failure | InvalidFrontier>;
  }
>()("tractorbeam-effect-draft/internal/Database") {}

export function transaction<A, E>(body: Effect.Effect<A, E, Transaction>) {
  return Effect.flatMap(Database, (db) => db.commit(body));
}
