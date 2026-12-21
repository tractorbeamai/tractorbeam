import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import { EngineError } from "./pipelineEngine.ts";
import type { DatabaseError, Storage, Transaction } from "./storage.ts";

export type Change = {
  write: Effect.Effect<void, DatabaseError, Transaction>;
  install: Effect.Effect<void>;
};

export type Writer = Effect.Success<ReturnType<typeof make>>;

export const make = Effect.fnUntraced(function* (db: Storage["Service"]) {
  const permit = yield* Semaphore.make(1);
  const stopped = Deferred.makeUnsafe<never, EngineError>();

  // Waiting is interruptible. Once admitted, prepare, persist and publish together.
  const exclusive = <A, E>(work: Effect.Effect<A, E>) =>
    work.pipe(Effect.uninterruptible, permit.withPermits(1));

  const commit = Effect.fnUntraced(function* (...changes: readonly Change[]) {
    yield* db
      .commit(Effect.forEach(changes, (change) => change.write, { concurrency: 1, discard: true }))
      .pipe(EngineError.refail);

    for (const change of changes) {
      yield* change.install;
    }
  });

  const stop = (cause: Cause.Cause<EngineError>) =>
    Deferred.fail(stopped, EngineError.make({ cause }));

  return { db, exclusive, commit, stop, stopped: Deferred.await(stopped) };
});
