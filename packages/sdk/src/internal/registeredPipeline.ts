import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { EngineStorage } from "./engineStorage.ts";
import type * as Fn from "./fn.ts";
import type * as Pipeline from "./pipeline.ts";
import * as PipelineEngine from "./pipelineEngine.ts";
import type { Fields, Query } from "./query.ts";
import * as Revision from "./revision.ts";

type Engine = {
  storage: EngineStorage;
  scope: Scope.Scope;
  exclusive: <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  wake: Effect.Effect<void>;
  stopped: Effect.Effect<never, PipelineEngine.EngineError>;
  retry: (id: string) => NonNullable<Fn.ExecutionOptions["retry"]>;
};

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
      const { rows, needs, created, failure } = yield* resume;
      waiting.clear();

      for (const id of needs) {
        waiting.add(id);
      }

      if (created) {
        yield* follow;
      } else if (needs.length) {
        // One of these may have been idle until now.
        yield* engine.wake;
      }

      if (failure) {
        return yield* failure;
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
      // Nothing may need these calls any more.
      Effect.ensuring(
        Effect.andThen(
          Effect.sync(() => reads.delete(waiting)),
          engine.wake,
        ),
      ),
      Effect.forkIn(engine.scope),
    );
  });

  // Lets waiters and free slots see a change.
  const follow = Effect.andThen(wake, engine.wake);

  const registration = {
    ready: Effect.suspend(() => storage.ready(awaited())),
    running: storage.running,
    find: storage.find,
    start: (...args: Parameters<typeof storage.start>) =>
      Effect.andThen(storage.start(...args), follow),
    stop: (...args: Parameters<typeof storage.stop>) =>
      Effect.andThen(storage.stop(...args), follow),
    settle: (...args: Parameters<typeof storage.settle>) =>
      Effect.andThen(storage.settle(...args), follow),
  };

  yield* storage.recover;
  yield* follow;

  // Whether the inputs through `position` still wait for work.
  // The writer lock keeps a step from landing between these reads.
  const unfinished = Effect.fnUntraced(function* (position: number) {
    const { remains, failure } = yield* storage.unfinished(position, awaited());

    if (failure) {
      return yield* failure;
    }

    return yield* waitIf(remains);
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
      yield* follow;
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
