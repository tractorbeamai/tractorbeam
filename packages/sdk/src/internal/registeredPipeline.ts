import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { Status as DeliveryStatus, Undeliverable } from "../Outbox.ts";
import type { EngineStorage } from "./engineStorage.ts";
import type * as Fn from "./fn.ts";
import * as LogicalCall from "./logicalCall.ts";
import { Status } from "./logicalCall.ts";
import * as Outbox from "./outbox.ts";
import type * as Pipeline from "./pipeline.ts";
import * as PipelineEngine from "./pipelineEngine.ts";
import type { History, Rejection } from "./pipelineStorage.ts";
import type { Fields, Query } from "./query.ts";
import * as Replay from "./replay.ts";

type Engine = {
  storage: EngineStorage;
  scope: Scope.Scope;
  exclusive: <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  wake: () => void;
  stopped: Effect.Effect<never, PipelineEngine.EngineError>;
  retry: (id: string) => NonNullable<Fn.ExecutionOptions["retry"]>;
  schedule: (
    id: string,
    calls: readonly LogicalCall.Attempt[],
    prepare?: (call: LogicalCall.Attempt) => Effect.Effect<LogicalCall.Attempt, Schema.SchemaError>,
  ) => Effect.Effect<void>;
  block: (id: string, cause: Cause.Cause<PipelineEngine.EngineError>) => void;
  failure: (id: string) => Cause.Cause<PipelineEngine.EngineError> | undefined;
};

const error = (cause: unknown) => PipelineEngine.EngineError.make({ cause });

export const make = Effect.fnUntraced(function* (pipeline: Pipeline.LogicalPlan, engine: Engine) {
  const retry = (id: string) => (outboxes.get(id) ?? { retry: engine.retry(id) }).retry;
  const outboxes = new Map(pipeline.outboxes.map((outbox) => [outbox.id, outbox]));
  const functions = new Map(pipeline.functions.map((fn) => [fn.id, fn]));
  const store = yield* engine.storage.pipeline(pipeline, (id) => retry(id).maxAttempts);

  // The calls each running finite query waits for.
  const awaited = new Set<ReadonlySet<string>>();

  const withWriterLock = <A, E>(work: Effect.Effect<A, E>) =>
    work.pipe(engine.exclusive, PipelineEngine.EngineError.refail);

  let changed = Deferred.makeUnsafe<void>();

  function wake() {
    const previous = changed;
    changed = Deferred.makeUnsafe();
    Deferred.doneUnsafe(previous, Effect.void);
  }

  // The queued calls that nothing needs. They don't start, and no insert waits for them.
  const idle = Effect.fnUntraced(function* (history: History) {
    const queued = new Map<string, string>();

    for (const { logicalCallId, memoKey, status } of history.logicalCalls.values()) {
      if (Status.guards.Queued(status)) {
        queued.set(memoKey, logicalCallId);
      }
    }

    if (queued.size) {
      for (const key of yield* store.needed) {
        queued.delete(key);
      }
    }

    const ids = new Set(queued.values());

    for (const waiting of awaited) {
      for (const id of waiting) {
        ids.delete(id);
      }
    }

    for (const [parent, requests] of history.dependencies) {
      if (!LogicalCall.settled(history.logicalCalls.get(parent)!)) {
        for (const { childLogicalCallId } of requests) {
          ids.delete(childLogicalCallId);
        }
      }
    }

    return ids;
  });

  const submit = Effect.fn(`${pipeline.name}.submit`, { captureStackTrace: false })(function* (
    query: Query<Fields>,
  ) {
    const { resume } = yield* store.read(query);
    const waiting = new Set<string>();

    const step = Effect.gen(function* () {
      const { history, rows, needs, created } = yield* resume;
      waiting.clear();

      for (const id of needs) {
        waiting.add(id);
      }

      if (created) {
        yield* follow(history);
      } else if (needs.length) {
        // One of these may have been idle until now.
        yield* schedule(history);
      }

      for (const id of needs) {
        const failure = engine.failure(id);

        if (failure) {
          return yield* Effect.failCause(failure);
        }
      }

      return { rows, waiting: needs.length ? changed : undefined };
    });

    const run = Effect.gen(function* () {
      for (;;) {
        const { rows, waiting } = yield* withWriterLock(step);

        if (!waiting) {
          return rows;
        }

        yield* Effect.raceFirst(Deferred.await(waiting), engine.stopped);
      }
    });

    awaited.add(waiting);

    return yield* run.pipe(
      Effect.ensuring(Effect.sync(() => awaited.delete(waiting))),
      Effect.forkIn(engine.scope),
    );
  });

  // Starts whatever a change made ready.
  const follow = Effect.fnUntraced(function* (history: History, rejection?: Rejection) {
    if (rejection) {
      block(rejection.ids, rejection.cause, history);
    }

    // A later parent can request a shared child that already failed dispatch.
    for (const { logicalCallId, status } of history.logicalCalls.values()) {
      if (Status.guards.Suspended(status) && !engine.failure(logicalCallId)) {
        const failed = history.dependencies
          .get(logicalCallId)!
          .find((edge) => engine.failure(edge.childLogicalCallId));

        if (failed) {
          block([logicalCallId], engine.failure(failed.childLogicalCallId)!, history);
        }
      }
    }

    wake();
    engine.wake();
    yield* schedule(history);
  });

  function block(
    ids: readonly string[],
    cause: Cause.Cause<PipelineEngine.EngineError>,
    history: History,
  ) {
    const affected = new Set(ids);

    for (const id of affected) {
      engine.block(id, cause);

      for (const [parent, dependencies] of history.dependencies) {
        if (dependencies.some((edge) => edge.childLogicalCallId === id)) {
          affected.add(parent);
        }
      }
    }

    wake();
  }

  const head = (id: string, history: History) =>
    history.deliveries.get(id)!.find(Outbox.unacknowledged);

  function next(id: string, logicalCallId: string, history: History) {
    if (engine.failure(logicalCallId)) {
      return;
    }

    if (outboxes.has(id)) {
      const row = head(id, history);
      return row?.deliveryId === logicalCallId
        ? LogicalCall.next(row, retry(id), history)
        : undefined;
    }

    const call = history.logicalCalls.get(logicalCallId);
    return call?.functionId === id ? LogicalCall.next(call, retry(id), history) : undefined;
  }

  const registration = {
    running: store.running,
    find: store.find,
    start: (...args: Parameters<typeof store.start>) =>
      Effect.flatMap(store.start(...args), (history) => follow(history)),
    settle: (...args: Parameters<typeof store.settle>) =>
      Effect.flatMap(store.settle(...args), ({ history, rejection }) => follow(history, rejection)),
    // The IDs of the given attempts that can still start.
    eligible: Effect.fnUntraced(function* (id: string, calls: readonly LogicalCall.Attempt[]) {
      const history = yield* store.history;
      const skipped = yield* idle(history);

      return new Set(
        calls
          .filter((call) => !skipped.has(call.logicalCallId))
          .filter((call) => next(id, call.logicalCallId, history)?.attempt === call.attempt)
          .map((call) => call.logicalCallId),
      );
    }),
    block: (ids: readonly string[], cause: Cause.Cause<PipelineEngine.EngineError>) =>
      Effect.map(store.history, (history) => block(ids, cause, history)),
  };

  const schedule = Effect.fnUntraced(function* (history: History) {
    const skipped = yield* idle(history);

    const fresh = history.logicalCalls
      .values()
      .filter((call) => !LogicalCall.settled(call) && !skipped.has(call.logicalCallId));

    for (const [id, rows] of Map.groupBy(fresh, (call) => call.functionId)) {
      const group = rows.flatMap((call) => next(id, call.logicalCallId, history) ?? []);

      yield* engine.schedule(id, group, (call) => Replay.prepare(call, functions, history));
    }

    for (const id of outboxes.keys()) {
      const row = head(id, history);

      const attempt = row && next(id, row.deliveryId, history);

      if (attempt) {
        yield* engine.schedule(id, [attempt]);
      }
    }
  });

  yield* Effect.flatMap(store.recover, (history) => follow(history));

  // Whether calls or deliveries from the inputs through `position` remain.
  // The writer lock keeps a step from landing between these reads.
  const unfinished = Effect.fnUntraced(function* (position: number) {
    const history = yield* store.history;
    const skipped = yield* idle(history);
    let pending = false;

    for (const call of history.logicalCalls.values()) {
      if (
        call.since === undefined ||
        call.since > position ||
        LogicalCall.settled(call) ||
        skipped.has(call.logicalCallId)
      ) {
        continue;
      }

      const failure = engine.failure(call.logicalCallId);

      if (failure) {
        return yield* Effect.failCause(failure);
      }

      pending = true;
    }

    for (const [outbox, rows] of history.deliveries) {
      const head = rows.find(Outbox.unacknowledged);

      if (
        !head ||
        !rows.some(
          (row) => row.since !== undefined && row.since <= position && Outbox.unacknowledged(row),
        )
      ) {
        continue;
      }

      if (DeliveryStatus.guards.Failed(head.status)) {
        return yield* error(
          Undeliverable.make({ outbox, deliveryId: head.deliveryId, attempts: head.attempt }),
        );
      }

      const failure = engine.failure(head.deliveryId);

      if (failure) {
        return yield* Effect.failCause(failure);
      }

      pending = true;
    }

    return pending ? changed : undefined;
  }, withWriterLock);

  const awaitThrough = Effect.fnUntraced(function* (position: number) {
    for (;;) {
      const waiting = yield* unfinished(position);

      if (!waiting) {
        return;
      }

      yield* Deferred.await(waiting);
    }
  });

  const send = Effect.fnUntraced(function* (inbox: string, id: string, events: readonly unknown[]) {
    const { receipt, history } = yield* store.accept(inbox, id, events);

    if (history) {
      yield* follow(history);
    }

    return Object.assign(Effect.raceFirst(awaitThrough(receipt.since), engine.stopped), {
      id: receipt.id,
    });
  });

  const operations = {
    send: (inbox, id, rows) => withWriterLock(send(inbox, id, rows)),
    submit: (query) => Effect.map(withWriterLock(submit(query)), Fiber.join),
    snapshot: store.snapshot,
    subscribe: store.subscribe,
  } satisfies Pipeline.Encoded;

  return { ...registration, plan: pipeline, operations };
});
