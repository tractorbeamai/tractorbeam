import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

import type * as Fn from "./Fn.ts";
import type * as Inbox from "./Inbox.ts";
import { named } from "./internal/service.ts";
import type * as Outbox from "./Outbox.ts";
import {
  PipelineEngine,
  type EngineError,
  type Snapshot,
  type Frame,
  type InvalidFrontier,
} from "./PipelineEngine.ts";
import type { Fields, Mode, Query } from "./Query.ts";

export type Members = {
  inboxes: readonly Inbox.Any[];
  functions: readonly Fn.Any[];
  views?: readonly { id: string; query: Query<Fields> }[];
  outboxes: readonly Outbox.Any[];
};

// Only logical data crosses into the engine. Even inline handlers belong to
// the worker, and a namespace includes declarations unreachable from outboxes.
export type Plan = {
  readonly name: string;
  readonly inboxes: readonly Pick<Inbox.Any, "id" | "schema">[];
  readonly functions: readonly Fn.Plan[];
  readonly views: readonly { id: string; query: Query<Fields> }[];
  readonly outboxes: readonly { id: string; query: Query<Fields>; mode: Mode }[];
};

type ReadError = EngineError | Schema.SchemaError;

/**
 * Backend operations for one registered pipeline. Rows use the encoded side
 * of `Schema.toType`: a number parsed from text stays a number on both paths.
 *
 * @stability unstable
 */
export interface Encoded {
  readonly append: (
    inbox: string,
    id: string,
    rows: readonly unknown[],
  ) => Effect.Effect<string, EngineError>;
  readonly collect: (query: Query<Fields>) => Effect.Effect<readonly unknown[], EngineError>;
  readonly snapshot: (query: Query<Fields>) => Effect.Effect<Snapshot<unknown>, EngineError>;
  readonly subscribe: (
    query: Query<Fields>,
    after: string,
  ) => Stream.Stream<Frame<unknown>, EngineError | InvalidFrontier>;
}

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
    inboxes: members.inboxes.map(({ id, schema }) => ({ id, schema })),
    functions: members.functions.map((member) => {
      const { id, fields, memo, output, logicalCalls, physicalCalls, attempts } =
        "definition" in member ? member.definition : member;

      return { id, key: fields, memo, output, logicalCalls, physicalCalls, attempts };
    }),
    views: (members.views ?? []).map(({ id, query }) => ({ id, query })),
    outboxes: members.outboxes.map((member) => {
      const { id, query } = "definition" in member ? member.definition : member;
      return { id, query, mode: query.mode };
    }),
  };

  const service = named<Service>()("Pipeline", name);

  const Live = Layer.effect(
    service,
    PipelineEngine.use((engine) => engine.register(plan)),
  );

  return Object.assign(service, members, { id: name, plan, layer: Live });
}
