import type { Frame, InvalidFrontier } from "@tractorbeam/sdk/internal/Database";
import { type Fields, Plan, type Query } from "@tractorbeam/sdk/Query";
import { ZSet } from "@tractorbeam/sdk/ZSet";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

export const EngineError = Schema.TaggedStruct("EngineError", {
  cause: Schema.Unknown,
});
export type EngineError = typeof EngineError.Type;

export type { Frame, InvalidFrontier } from "@tractorbeam/sdk/internal/Database";
type ReadError = EngineError | Schema.SchemaError;

// Bind one engine to an authorized pipeline revision.
export class Engine extends Context.Service<
  Engine,
  {
    readonly append: <A>(
      inbox: { kind: "inbox"; id: string; schema: Schema.Schema<A> },
      id: string,
      rows: ZSet<NoInfer<A>>,
    ) => Effect.Effect<string, EngineError>;
    readonly snapshot: <F extends Fields>(
      query: Query<F>,
    ) => Effect.Effect<Frame<Schema.Struct.Type<F>>, ReadError>;
    // Resume state by net changes. For every occurrence, query immutable event rows.
    readonly subscribe: <F extends Fields>(
      query: Query<F>,
      after: string,
    ) => Stream.Stream<Frame<Schema.Struct.Type<F>>, ReadError | InvalidFrontier>;
  }
>()("@tractorbeam/engine/Engine") {}

// WorkflowEngine.Encoded pattern: adapters exchange schema-erased database values.
// Preserve bytes, bigint and signed weights. Wire encoding belongs to the adapter.
// TODO: Lower query plans to #3355 operators once per revision. Never ship handlers
// in the plan or run TypeScript in a transaction that can retry on conflict.
export interface Encoded {
  readonly append: (
    inbox: string,
    id: string,
    rows: ZSet<unknown>,
  ) => Effect.Effect<string, EngineError>;
  readonly snapshot: (query: Query<Fields>) => Effect.Effect<Frame<unknown>, EngineError>;
  readonly subscribe: (
    query: Query<Fields>,
    after: string,
  ) => Stream.Stream<Frame<unknown>, EngineError | InvalidFrontier>;
}

function decodeFrame<F extends Fields>(query: Query<F>) {
  const decode = Schema.decodeUnknownEffect(ZSet.schema(query[Plan]));

  return (frame: Frame<unknown>) =>
    Effect.map(decode(frame.rows), (rows) => ({ frontier: frame.frontier, rows }));
}

// The trusted adapter owns admission, stale-claim rejection and result commits.
// A typed failure is a result. Defects and invalid backend payloads are not.
export const makeUnsafe = (backend: Encoded): Engine["Service"] =>
  Engine.of({
    append: (inbox, id, rows) =>
      Schema.decodeEffect(ZSet.schema(inbox.schema))(rows).pipe(
        Effect.mapError((cause) => EngineError.make({ cause })),
        Effect.flatMap((valid) => backend.append(inbox.id, id, valid)),
      ),
    snapshot: (query) => Effect.flatMap(backend.snapshot(query), decodeFrame(query)),
    subscribe: (query, after) =>
      Stream.mapEffect(backend.subscribe(query, after), decodeFrame(query)),
  });

export const layer = <E, R>(backend: Effect.Effect<Encoded, E, R>) =>
  Layer.effect(Engine, Effect.map(backend, makeUnsafe));
