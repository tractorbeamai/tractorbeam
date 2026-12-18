import type * as Context from "effect/Context";

import { PipelineEngine } from "./PipelineEngine.ts";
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
export type Pipeline = {
  readonly name: string;
  readonly inboxes: readonly { id: string }[];
  readonly functions: readonly { id: string; key: readonly string[] | undefined; memo: boolean }[];
  readonly views: readonly { id: string; query: Query<Fields> }[];
  readonly outboxes: readonly { id: string; query: Query<Fields>; mode: Mode }[];
};

export function make<const N extends string, const M extends Members>(name: N, members: M) {
  const plan: Pipeline = {
    name,
    inboxes: members.inboxes.map(({ id }) => ({ id })),
    functions: members.functions.map(({ id, fields, memo }) => ({ id, key: fields, memo })),
    views: (members.views ?? []).map(({ id, query }) => ({ id, query })),
    outboxes: members.outboxes.map(({ id, query }) => ({ id, query, mode: query.mode })),
  };

  return {
    name,
    ...members,
    register: (revision: string) => PipelineEngine.use((engine) => engine.register(plan, revision)),
  };
}
