import type * as Context from "effect/Context";

import type { Fields, Query } from "./Query.ts";
import type { Target } from "./Worker.ts";

export type Members = {
  inboxes: readonly (Context.Key<`Inbox/${string}`, unknown> & { id: string })[];
  functions: readonly (Target &
    Context.Key<`Function/${string}`, unknown> & {
      id: string;
      memoKey: (input: never) => readonly [string, unknown];
      memo: boolean;
    })[];
  views?: readonly { id: string; query: Query<Fields> }[];
  outboxes: readonly (Target &
    Context.Key<`Outbox/${string}`, unknown> & {
      id: string;
      query: Query<Fields>;
    })[];
};

export function make<const N extends string, const M extends Members>(name: N, members: M) {
  return { name, ...members };
}
