import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import type * as Inbox from "../Inbox.ts";
import type * as Outbox from "../Outbox.ts";
import type { View } from "../View.ts";
import * as Fn from "./fn.ts";
import {
  PipelineEngine,
  type EngineError,
  type Snapshot,
  type Frame,
  type InvalidCursor,
} from "./pipelineEngine.ts";
import type { Fields, Query } from "./query.ts";
import { named } from "./service.ts";

export type Members = {
  inboxes: readonly Inbox.Any[];
  functions: readonly Fn.Any[];
  views?: readonly View<Fields>[];
  outboxes: readonly Outbox.Any[];
};

export type LogicalOutbox = {
  readonly id: string;
  readonly query: Query<Fields>;
  readonly retry: NonNullable<Fn.ExecutionOptions["retry"]>;
  readonly deliveries: { id: string; schema: Schema.Top };
  readonly physicalCalls: { id: string; schema: Schema.Top };
};

// Only logical data crosses into the engine. Even inline handlers belong to
// the worker, and a namespace includes declarations unreachable from outboxes.
export type LogicalPlan = {
  readonly name: string;
  readonly inboxes: readonly Pick<Inbox.Any, "id" | "schema">[];
  readonly functions: readonly Fn.Logical[];
  readonly views: readonly { id: string; query: Query<Fields> }[];
  readonly outboxes: readonly LogicalOutbox[];
};

type ReadError = EngineError | Schema.SchemaError;

export type Receipt = {
  readonly id: string;
  readonly await: Effect.Effect<void, EngineError>;
};

export type Evaluation<A, E = ReadError> = { readonly await: Effect.Effect<readonly A[], E> };

export type QueryResult<F extends Fields, Wait extends boolean> = Effect.Effect<
  Wait extends false ? Evaluation<Schema.Struct.Type<F>> : readonly Schema.Struct.Type<F>[],
  Wait extends false ? EngineError : ReadError
>;

/**
 * Backend operations for one registered pipeline. Rows use the encoded side
 * of `Schema.toType`: a number parsed from text stays a number on both paths.
 */
export interface Encoded {
  readonly send: (
    inbox: string,
    id: string,
    rows: readonly unknown[],
  ) => Effect.Effect<Receipt, EngineError>;
  readonly submit: (
    query: Query<Fields>,
  ) => Effect.Effect<Evaluation<unknown, EngineError>, EngineError>;
  readonly snapshot: (view: string) => Effect.Effect<Snapshot<unknown>, EngineError>;
  readonly subscribe: (
    view: string,
    after: string,
  ) => Stream.Stream<Frame<unknown>, EngineError | InvalidCursor>;
}

export interface Service {
  readonly send: <A>(
    inbox: { kind: "inbox"; id: string; schema: Schema.Schema<A> },
    id: string,
    rows: readonly NoInfer<A>[],
  ) => Effect.Effect<Receipt, EngineError>;
  // One-shot demand can run workers. Only snapshot and subscribe are passive.
  readonly query: {
    <F extends Fields>(query: Query<F>): QueryResult<F, true>;
    <F extends Fields, Wait extends boolean>(
      query: Query<F>,
      options: { readonly wait: Wait },
    ): QueryResult<F, Wait>;
  };
  readonly snapshot: <F extends Fields>(
    view: View<F>,
  ) => Effect.Effect<Snapshot<Schema.Struct.Type<F>>, ReadError>;
  // Resume state by net changes. For every occurrence, query immutable event rows.
  readonly subscribe: <F extends Fields>(
    view: View<F>,
    after: string,
  ) => Stream.Stream<Frame<Schema.Struct.Type<F>>, ReadError | InvalidCursor>;
}

function unique(kind: string, members: readonly { readonly id: string }[]) {
  const ids = new Set<string>();

  for (const { id } of members) {
    if (ids.has(id)) {
      throw new Error(`Duplicate ${kind}: ${id}`);
    }

    ids.add(id);
  }
}

export function plan(name: string, members: Members) {
  const logicalPlan: LogicalPlan = {
    name,
    inboxes: members.inboxes.map(({ id, schema }) => ({ id, schema })),
    functions: members.functions.map((member) =>
      Struct.pick("definition" in member ? member.definition : member, [
        "id",
        "input",
        "output",
        "error",
        Fn.Operation,
        "key",
        "logicalCalls",
        "physicalCalls",
        "dependencies",
      ]),
    ),
    views: (members.views ?? []).map(({ id, query }) => ({ id, query })),
    outboxes: members.outboxes.map((member) =>
      Struct.pick("definition" in member ? member.definition : member, [
        "id",
        "query",
        "retry",
        "deliveries",
        "physicalCalls",
      ]),
    ),
  };

  unique("function or outbox name", [...logicalPlan.functions, ...logicalPlan.outboxes]);

  unique("relation", [
    ...logicalPlan.inboxes,
    ...logicalPlan.views,
    ...logicalPlan.functions.flatMap((fn) => [fn.logicalCalls, fn.physicalCalls, fn.dependencies]),
    ...logicalPlan.outboxes.flatMap((outbox) => [outbox.deliveries, outbox.physicalCalls]),
  ]);

  return logicalPlan;
}

export function make<const N extends string, const M extends Members>(name: N, members: M) {
  const logicalPlan = plan(name, members);
  const service = named<Service>()("Pipeline", name);

  const Live = Layer.effect(
    service,
    PipelineEngine.use((engine) => engine.register(logicalPlan)),
  );

  return Object.assign(service, members, { id: name, layer: Live });
}
