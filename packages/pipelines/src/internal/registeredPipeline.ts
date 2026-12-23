import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { Database } from "./database/database.ts";
import { EngineError } from "./engineError.ts";
import type { Attempt } from "./execution/physicalCall.ts";
import type { Assignments } from "./local/assignments.ts";
import * as PipelineExecution from "./local/pipelineExecution.ts";
import type { Observer } from "./pipelineReport.ts";
import type { Fields, Query } from "./query.ts";
import type * as Pipeline from "./registration/pipeline.ts";
import type { Retry } from "./retry.ts";
import * as Revision from "./revision.ts";

type Engine = {
  db: Database["Service"];
  assignments: Assignments;
  observers: readonly Observer[];
  scope: Scope.Scope;
  exclusive: <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  wake: Effect.Effect<void>;
  stopped: Effect.Effect<never, EngineError>;
  retry: (id: string) => Retry;
  place: number;
};

export const make = Effect.fnUntraced(function* (pipeline: Pipeline.LogicalPlan, engine: Engine) {
  const retry = (id: string) => (outboxes.get(id) ?? { retry: engine.retry(id) }).retry;
  const outboxes = new Map(pipeline.outboxes.map((outbox) => [outbox.id, outbox]));

  const execution = yield* PipelineExecution.make(
    pipeline,
    engine.db,
    engine.assignments,
    engine.observers,
    retry,
    engine.place,
  );

  // The calls each running finite query waits for.
  const reads = new Set<ReadonlySet<string>>();
  const awaited = () => new Set([...reads].flatMap((waiting) => [...waiting]));

  const withWriterLock = <A, E>(work: Effect.Effect<A, E>) =>
    work.pipe(engine.exclusive, EngineError.refail);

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
    const { resume } = yield* execution.read(query);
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
    work: execution.work,
    awaited,
    canStart: (attempts: readonly Attempt[]) =>
      Effect.suspend(() => execution.canStart(attempts, awaited())),
    attempt: execution.attempt,
    find: execution.find,
    start: (...args: Parameters<typeof execution.start>) =>
      Effect.andThen(execution.start(...args), follow),
    stop: (...args: Parameters<typeof execution.stop>) =>
      Effect.andThen(execution.stop(...args), follow),
    settle: (...args: Parameters<typeof execution.settle>) =>
      Effect.andThen(execution.settle(...args), follow),
  };

  yield* execution.recover;
  yield* follow;

  // Whether the inputs through `position` still wait for work.
  // The writer lock keeps a step from landing between these reads.
  const unfinished = Effect.fnUntraced(function* (position: number) {
    const { remains, failure } = yield* execution.unfinished(position, awaited());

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

  const send = Effect.fnUntraced(function* (inbox: string, rows: readonly Pipeline.Input[]) {
    const { receipt, created } = yield* execution.accept(inbox, rows);

    if (created) {
      yield* follow;
    }

    return Object.assign(Effect.raceFirst(awaitThrough(receipt.since), engine.stopped), {
      id: receipt.id,
    });
  });

  const operations = {
    send: (inbox, rows) => withWriterLock(send(inbox, rows)),
    submit: (query) => Effect.map(withWriterLock(submit(query)), Fiber.join),
    snapshot: execution.snapshot,
    subscribe: execution.subscribe,
  } satisfies Pipeline.Encoded;

  return { ...registration, plan: pipeline, operations };
});
