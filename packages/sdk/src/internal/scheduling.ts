import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { Writer } from "./engineWriter.ts";
import { Requirements } from "./fn.ts";
import * as Invocation from "./invocation.ts";
import { EngineError } from "./pipelineEngine.ts";
import type * as Budgets from "./resourceBudgets.ts";
import * as Scheduler from "./scheduler.ts";
import { project } from "./value.ts";
import type { Procedure } from "./workerProtocol.ts";

export type Pending = Budgets.Demand & {
  entry: Scheduler.Computation;
  rpc: Procedure;
  call: Invocation.Attempt;
  parent: { traceId: string; spanId: string; sampled: boolean } | undefined;
};

export class Unschedulable extends Schema.TaggedError<Unschedulable>(
  "@tractorbeam/sdk/internal/assignments/Unschedulable",
)("Unschedulable", { tag: Schema.String, index: Schema.Int }) {}

type State = Data.TaggedEnum<{
  Preparing: {};
  Pending: { item: Pending };
  Blocked: { cause: Cause.Cause<EngineError> };
}>;

// Durable invocation status takes over when an execution starts. Backoff and
// replay preparation both reserve an invocation before it enters selection.
export function make(writer: Writer, resources: Effect.Success<ReturnType<typeof Budgets.make>>) {
  const State = Data.taggedEnum<State>();
  const states = new Map<string, State>();

  function* pending() {
    for (const state of states.values()) {
      if (State.$is("Pending")(state)) {
        yield state.item;
      }
    }
  }

  function snapshot() {
    const items = [...pending()];

    if (!items.length) {
      return;
    }

    const jobs = new Map(items.map((item) => [item.entry.id, item]));
    const entries = new Map(items.map(({ entry }) => [entry.id, entry]));
    return {
      pending: [...entries.values()],
      check: resources.snapshot(items),
      batch(candidate: Scheduler.Candidate) {
        Scheduler.validate(entries, candidate);
        return Arr.map(candidate.calls, (id) => jobs.get(id)!);
      },
    };
  }

  let next = 0;
  let changed = Deferred.makeUnsafe<void>();

  const wake = () => {
    const previous = changed;
    changed = Deferred.makeUnsafe();
    Deferred.doneUnsafe(previous, Effect.void);
  };

  const enqueueBatch = Effect.fn("Scheduling.enqueue", { captureStackTrace: false })(function* (
    pipeline: string,
    rpc: Procedure,
    calls: readonly Invocation.Attempt[],
  ) {
    const { batch } = Context.get(rpc.annotations, Requirements);
    const maxSize = batch?.maxSize ?? 1;

    if (!Number.isSafeInteger(maxSize) || maxSize < 1) {
      return yield* Effect.die("Invalid batch size");
    }

    const span = yield* Effect.option(Effect.currentSpan);

    const parent = Option.getOrUndefined(
      Option.map(span, ({ traceId, spanId, sampled }) => ({ traceId, spanId, sampled })),
    );

    const inputs = calls.map((call) => call.input);
    const demands = yield* resources.prepare(rpc._tag, inputs);
    const now = yield* Clock.currentTimeMillis;
    const groupId = next;
    const check = resources.snapshot([...pending()]);
    const ready: Pending[] = [];

    for (const [index, call] of calls.entries()) {
      const entry = {
        id: next++,
        maxSize,
        batchKey: [groupId, ...(batch?.key ? project(call.input, batch.key) : [])],
      };

      const item = { pipeline, rpc, call, entry, index, demands, parent };

      const evaluation = yield* Effect.try({
        try: () => check([item], now),
        catch: (cause) => EngineError.make({ cause }),
      });

      if (evaluation.status === "impossible") {
        return yield* Unschedulable.make({ tag: rpc._tag, index });
      }

      ready.push(item);
    }

    for (const item of ready) {
      const id = item.call.invocationId;

      if (!State.$is("Blocked")(states.get(id))) {
        // Preserve enqueue order, independent of how long preparation took.
        states.delete(id);
        states.set(id, State.Pending({ item }));
      }
    }

    wake();
  }, writer.exclusive);

  const enqueue = (pipeline: string, rpc: Procedure, calls: readonly Invocation.Attempt[]) =>
    Effect.forEach(
      Map.groupBy(calls, (call) => call.delay),
      ([ms, batch]) => {
        const work = enqueueBatch(pipeline, rpc, batch);
        return ms > 0 ? Effect.delay(work, ms) : work;
      },
      { concurrency: 16, discard: true },
    );

  return {
    enqueue,
    snapshot,
    wake,
    get revision() {
      return changed;
    },
    has: (id: string) => states.has(id),
    prepare(id: string) {
      states.set(id, State.Preparing());
    },
    current(item: Pending) {
      const state = states.get(item.call.invocationId);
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
