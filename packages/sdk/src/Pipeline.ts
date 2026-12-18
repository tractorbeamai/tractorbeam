import type * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

import { named } from "./internal/service.ts";
import {
  PipelineEngine,
  type EngineError,
  type Snapshot,
  type Frame,
  type InvalidFrontier,
} from "./PipelineEngine.ts";
import type { Fields, Mode, Query } from "./Query.ts";
import type { Target } from "./Worker.ts";

export type Members = {
  inboxes: readonly (Context.Key<`Inbox/${string}`, unknown> & { id: string })[];
  functions: readonly ((Context.Key<`Function/${string}`, unknown> | Target) & {
    id: string;
    fields: readonly string[] | undefined;
    memo: boolean;
  })[];
  views?: readonly { id: string; query: Query<Fields> }[];
  outboxes: readonly ((Context.Key<`Outbox/${string}`, unknown> | Target) & {
    id: string;
    query: Query<Fields> & { mode: Mode };
  })[];
};

// Only logical data crosses into the engine. Even inline handlers belong to
// the worker, and a namespace includes declarations unreachable from outboxes.
export type Plan = {
  readonly name: string;
  readonly inboxes: readonly { id: string }[];
  readonly functions: readonly { id: string; key: readonly string[] | undefined; memo: boolean }[];
  readonly views: readonly { id: string; query: Query<Fields> }[];
  readonly outboxes: readonly { id: string; query: Query<Fields>; mode: Mode }[];
};

type ReadError = EngineError | Schema.SchemaError;

export interface Service {
  readonly append: <A>(
    inbox: { kind: "inbox"; id: string; schema: Schema.Schema<A> },
    id: string,
    rows: readonly NoInfer<A>[],
  ) => Effect.Effect<string, EngineError>;
  // One-shot demand can run workers. Only snapshot and subscribe are passive.
  readonly collect: <F extends Fields>(
    query: Query<F>,
  ) => Effect.Effect<readonly Schema.Struct.Type<F>[], ReadError>;
  readonly snapshot: <F extends Fields>(
    query: Query<F>,
  ) => Effect.Effect<Snapshot<Schema.Struct.Type<F>>, ReadError>;
  // Resume state by net changes. For every occurrence, query immutable event rows.
  readonly subscribe: <F extends Fields>(
    query: Query<F>,
    after: string,
  ) => Stream.Stream<Frame<Schema.Struct.Type<F>>, ReadError | InvalidFrontier>;
}

export function make<const N extends string, const M extends Members>(name: N, members: M) {
  const plan: Plan = {
    name,
    inboxes: members.inboxes.map(({ id }) => ({ id })),
    functions: members.functions.map(({ id, fields, memo }) => ({ id, key: fields, memo })),
    views: (members.views ?? []).map(({ id, query }) => ({ id, query })),
    outboxes: members.outboxes.map(({ id, query }) => ({ id, query, mode: query.mode })),
  };

  const service = named<Service>()("Pipeline", name);

  const Live = Layer.effect(
    service,
    PipelineEngine.use((engine) => engine.register(plan)),
  );

  return Object.assign(service, members, { id: name, layer: Live });
}
