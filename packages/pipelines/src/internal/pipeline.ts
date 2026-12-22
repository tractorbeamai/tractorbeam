import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import type * as Inbox from "../Inbox.ts";
import type { View } from "../View.ts";
import type { EngineError } from "./engineError.ts";
import * as Fn from "./fn.ts";
import type * as Outbox from "./outbox.ts";
import {
  PipelineEngine,
  type Evaluate,
  type ReadError,
  type Snapshot,
  type Frame,
  type InvalidCursor,
} from "./pipelineEngine.ts";
import type { Fields, Query } from "./query.ts";
import { named } from "./service.ts";

export type Queries = Readonly<
  Record<
    string,
    | Query<Fields>
    | {
        readonly parameters: readonly string[];
        readonly decode: (values: unknown) => Effect.Effect<Query<Fields>, Schema.SchemaError>;
      }
  >
>;

export type Members<
  Inboxes extends readonly Inbox.Any[] = readonly Inbox.Any[],
  Functions extends readonly Fn.Any[] = readonly Fn.Any[],
  Views extends readonly View<Fields>[] = readonly View<Fields>[],
  Outboxes extends readonly Outbox.Any[] = readonly Outbox.Any[],
  Named extends Queries = Queries,
> = {
  readonly inboxes?: Inboxes;
  readonly functions?: Functions;
  readonly views?: Views;
  readonly outboxes?: Outboxes;
  readonly queries?: Named;
};

// Only logical data crosses into the engine. Even inline handlers belong to
// the worker, and a namespace includes declarations unreachable from outboxes.
export type LogicalPlan = {
  readonly name: string;
  readonly inboxes: readonly Pick<Inbox.Any, "id" | "schema">[];
  readonly functions: readonly Fn.Logical[];
  readonly views: readonly { id: string; query: Query<Fields> }[];
  readonly outboxes: readonly Outbox.Logical[];
};

export type Statement = Query<Fields> | Inbox.Insert;
export type Evaluation<A, E = ReadError> = Effect.Effect<A, E>;
export type InsertEvaluation = Evaluation<void, EngineError> & { readonly id: string };

/**
 * Backend operations for one registered pipeline. Rows use the encoded side
 * of `Schema.toType`: a number parsed from text stays a number on both paths.
 */
export interface Encoded {
  readonly send: (
    inbox: string,
    id: string,
    rows: readonly unknown[],
  ) => Effect.Effect<InsertEvaluation, EngineError>;
  readonly submit: (
    query: Query<Fields>,
  ) => Effect.Effect<Evaluation<readonly unknown[]>, EngineError>;
  readonly snapshot: (view: string) => Effect.Effect<Snapshot<unknown>, EngineError>;
  readonly subscribe: (
    view: string,
    after: string,
  ) => Stream.Stream<Frame<unknown>, EngineError | InvalidCursor>;
}

export interface Service {
  readonly evaluate: Evaluate;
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

export function plan(name: string, members: Required<Omit<Members, "queries">>) {
  const logicalPlan: LogicalPlan = {
    name,
    inboxes: members.inboxes.map(({ id, schema }) => ({ id, schema })),
    functions: members.functions.map(
      (member) => ("definition" in member ? member.definition : member)[Fn.Logical],
    ),
    views: members.views.map(({ id, query }) => ({ id, query })),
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

// Inferring each list separately rejects misspelled members, which a single
// parameter constrained by optional properties would accept and ignore.
export function make<
  const N extends string,
  const Inboxes extends readonly Inbox.Any[] = readonly [],
  const Functions extends readonly Fn.Any[] = readonly [],
  const Views extends readonly View<Fields>[] = readonly [],
  const Outboxes extends readonly Outbox.Any[] = readonly [],
  const Named extends Queries = {},
>(name: N, members: Members<Inboxes, Functions, Views, Outboxes, Named>) {
  const { inboxes = [], functions = [], views = [], outboxes = [], queries = {} } = members;

  // An omitted list infers as its default, `readonly []`.
  const lists = { inboxes, functions, views, outboxes, queries } as Required<typeof members>;
  const logicalPlan = plan(name, lists);
  const service = named<Service>()("Pipeline", name);

  const Live = Layer.effect(
    service,
    PipelineEngine.use((engine) => engine.register(logicalPlan)),
  );

  return Object.assign(service, lists, { id: name, layer: Live });
}
