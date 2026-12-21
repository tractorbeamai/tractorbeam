import type * as Cause from "effect/Cause";
import * as Data from "effect/Data";

import type { EngineError } from "./pipelineEngine.ts";

type State<A> = Data.TaggedEnum<{
  Preparing: {};
  Pending: { item: A };
  Blocked: { cause: Cause.Cause<EngineError> };
}>;

// Durable invocation status takes over when an execution starts. Backoff and
// replay preparation both reserve an invocation before it enters selection.
export function make<A>() {
  const State = Data.taggedEnum<State<A>>();
  const states = new Map<string, State<A>>();
  return {
    has: (id: string) => states.has(id),
    prepare(id: string) {
      states.set(id, State.Preparing());
    },
    enqueue(id: string, item: A) {
      if (State.$is("Blocked")(states.get(id))) {
        return;
      }

      // Preserve enqueue order, independent of how long preparation took.
      states.delete(id);
      states.set(id, State.Pending({ item }));
    },
    *pending() {
      for (const state of states.values()) {
        if (State.$is("Pending")(state)) {
          yield state.item;
        }
      }
    },
    current(id: string, item: A) {
      const state = states.get(id);
      return State.$is("Pending")(state) && state.item === item;
    },
    remove(id: string) {
      states.delete(id);
    },
    block(id: string, cause: Cause.Cause<EngineError>) {
      states.set(id, State.Blocked({ cause }));
    },
    failure(id: string) {
      const state = states.get(id);
      return State.$is("Blocked")(state) ? state.cause : undefined;
    },
  };
}
