import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { EngineStorage } from "./engineStorage.ts";
import type * as Fn from "./fn.ts";
import type * as LogicalCall from "./logicalCall.ts";
import type * as Pipeline from "./pipeline.ts";
import * as PipelineEngine from "./pipelineEngine.ts";
import type { Rejection } from "./pipelineStorage.ts";
import type { Fields, Query } from "./query.ts";
import * as Revision from "./revision.ts";

type Engine = {
  storage: EngineStorage;
  scope: Scope.Scope;
  exclusive: <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  wake: Effect.Effect<void>;
  stopped: Effect.Effect<never, PipelineEngine.EngineError>;
  retry: (id: string) => NonNullable<Fn.ExecutionOptions["retry"]>;
  schedule: (id: string, calls: readonly LogicalCall.Attempt[]) => Effect.Effect<void>;
  block: (id: string, cause: Cause.Cause<PipelineEngine.EngineError>) => void;
  // The calls that must not run again until a restart, and why.
  blocked: () => ReadonlyMap<string, Cause.Cause<PipelineEngine.EngineError>>;
  failure: (id: string) => Cause.Cause<PipelineEngine.EngineError> | undefined;
};

const error = (cause: unknown) => PipelineEngine.EngineError.make({ cause });

export const make = Effect.fnUntraced(function* (pipeline: Pipeline.LogicalPlan, engine: Engine) {
  const retry = (id: string) => (outboxes.get(id) ?? { retry: engine.retry(id) }).retry;
  const outboxes = new Map(pipeline.outboxes.map((outbox) => [outbox.id, outbox]));
  const storage = yield* engine.storage.pipeline(pipeline, retry);

  // The calls each running finite query waits for.
  const reads = new Set<ReadonlySet<string>>();
  const awaited = () => new Set([...reads].flatMap((waiting) => [...waiting]));

  const withWriterLock = <A, E>(work: Effect.Effect<A, E>) =>
    work.pipe(engine.exclusive, PipelineEngine.EngineError.refail);

  const revision = yield* Revision.make;
  const wake = Revision.advance(revision);

  // The revision to wait past while work remains.
  const waitIf = (remains: boolean) =>
    Effect.map(SubscriptionRef.get(revision), (seen) =>
      remains ? Option.some(seen) : Option.none(),
    );

  const submit = Effect.fn(`${pipeline.name}.submit`, { captureStackTrace: false })(function* (
    query: Query<Fields>,
  ) {
    const { resume } = yield* storage.read(query);
    const waiting = new Set<string>();

    const step = Effect.gen(function* () {
      const { rows, needs, created } = yield* resume;
      waiting.clear();

      for (const id of needs) {
        waiting.add(id);
      }

      if (created) {
        yield* follow();
      } else if (needs.length) {
        // One of these may have been idle until now.
        yield* schedule;
      }

      for (const id of needs) {
        const failure = engine.failure(id);

        if (failure) {
          return yield* Effect.failCause(failure);
        }
      }

      const waitPast = yield* waitIf(needs.length > 0);
      return { rows, waitPast };
    });

    const run = Effect.gen(function* () {
      for (;;) {
        const { rows, waitPast } = yield* engine.exclusive(step);

        if (Option.isNone(waitPast)) {
          return rows;
        }

        yield* Effect.raceFirst(Revision.changed(revision, waitPast.value), engine.stopped);
      }
    });

    reads.add(waiting);

    return yield* run.pipe(
      Effect.ensuring(Effect.sync(() => reads.delete(waiting))),
      Effect.forkIn(engine.scope),
    );
  });

  // Starts whatever a change made ready.
  const follow = Effect.fnUntraced(function* (rejection?: Rejection) {
    if (rejection) {
      yield* block(rejection.ids, rejection.cause);
    }

    // A later parent can request a shared child that already failed dispatch.
    for (const [id, cause] of engine.blocked()) {
      for (const parent of yield* storage.dependents([id])) {
        if (!engine.failure(parent)) {
          engine.block(parent, cause);
        }
      }
    }

    yield* wake;
    yield* engine.wake;
    yield* schedule;
  });

  const block = Effect.fnUntraced(function* (
    ids: readonly string[],
    cause: Cause.Cause<PipelineEngine.EngineError>,
  ) {
    const dependents = yield* storage.dependents(ids);

    for (const id of [...ids, ...dependents]) {
      engine.block(id, cause);
    }

    yield* wake;
  });

  // What can start, by function or outbox, leaving out what is blocked.
  const ready = Effect.suspend(() => storage.ready(awaited())).pipe(
    Effect.map((attempts) =>
      Array.from(attempts, ([id, calls]) => ({
        id,
        calls: calls.filter((call) => !engine.failure(call.logicalCallId)),
      })),
    ),
  );

  const schedule = Effect.gen(function* () {
    for (const { id, calls } of yield* ready) {
      yield* engine.schedule(id, calls);
    }
  });

  const registration = {
    running: storage.running,
    find: storage.find,
    start: (...args: Parameters<typeof storage.start>) =>
      Effect.andThen(storage.start(...args), follow()),
    settle: (...args: Parameters<typeof storage.settle>) =>
      Effect.flatMap(storage.settle(...args), follow),
    // The IDs of the given attempts that can still start.
    eligible: Effect.fnUntraced(function* (id: string, calls: readonly LogicalCall.Attempt[]) {
      const groups = yield* ready;
      const current = groups.find((group) => group.id === id)?.calls ?? [];
      const attempts = new Map(current.map((call) => [call.logicalCallId, call.attempt]));

      return new Set(
        calls
          .filter((call) => attempts.get(call.logicalCallId) === call.attempt)
          .map((call) => call.logicalCallId),
      );
    }),
    block,
  };

  yield* storage.recover;
  yield* follow();

  // Whether calls or deliveries from the inputs through `position` remain.
  // The writer lock keeps a step from landing between these reads.
  const unfinished = Effect.fnUntraced(function* (position: number) {
    const { ids, undeliverable } = yield* storage.unfinished(position, awaited());

    for (const id of ids) {
      const failure = engine.failure(id);

      if (failure) {
        return yield* Effect.failCause(failure);
      }
    }

    if (undeliverable) {
      return yield* error(undeliverable);
    }

    return yield* waitIf(ids.length > 0);
  }, withWriterLock);

  const awaitThrough = Effect.fnUntraced(function* (position: number) {
    for (;;) {
      const waitPast = yield* unfinished(position);

      if (Option.isNone(waitPast)) {
        return;
      }

      yield* Revision.changed(revision, waitPast.value);
    }
  });

  const send = Effect.fnUntraced(function* (inbox: string, id: string, events: readonly unknown[]) {
    const { receipt, created } = yield* storage.accept(inbox, id, events);

    if (created) {
      yield* follow();
    }

    return Object.assign(Effect.raceFirst(awaitThrough(receipt.since), engine.stopped), {
      id: receipt.id,
    });
  });

  const operations = {
    send: (inbox, id, rows) => withWriterLock(send(inbox, id, rows)),
    submit: (query) => Effect.map(withWriterLock(submit(query)), Fiber.join),
    snapshot: storage.snapshot,
    subscribe: storage.subscribe,
  } satisfies Pipeline.Encoded;

  return { ...registration, plan: pipeline, operations };
});
