import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Function from "effect/Function";
import * as Inspectable from "effect/Inspectable";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { EngineError } from "../engine.ts";
import type { Retry } from "../execution/logicalCall.ts";
import * as LogicalCall from "../execution/logicalCall.ts";
import * as PhysicalCall from "../execution/physicalCall.ts";
import type { Suspended } from "../execution/replay.ts";
import * as Replay from "../execution/replay.ts";
import * as Outbox from "../outbox.ts";
import type { Fields, Query } from "../query/query.ts";
import { encode } from "../query/value.ts";
import { emit, type Observer } from "../registration/pipeline.ts";
import type * as Pipeline from "../registration/pipeline.ts";
import * as PipelinePlan from "../registration/plan.ts";
import type { UsageObservers } from "../scheduling/resource.ts";
import type { Lease } from "../storage/assignments.ts";
import type { LogicalCallRow, Ready, Use } from "../storage/history.ts";
import type { Storage } from "../storage/storage.ts";
import type { StorageError, Transaction } from "../storage/transaction.ts";
import type { ViewError } from "../storage/views.ts";
import type { Assignments, Grant } from "./assignments.ts";

// Counts changes to some state. Read it before the state, then wait for a
// later one. A change between the two still ends the wait, which it would not
// with a Latch.
type Revision = SubscriptionRef.SubscriptionRef<number>;

export const revision = SubscriptionRef.make(0);
export const notify = (self: Revision) => SubscriptionRef.update(self, (n) => n + 1);

export const changed = (self: Revision, seen: number) =>
  SubscriptionRef.changes(self).pipe(
    Stream.filter((current) => current !== seen),
    Stream.runHead,
    Effect.asVoid,
  );

type FunctionUse = Use & { readonly functionId: string };

type Failure = EngineError | StorageError | ViewError | Schema.SchemaError;

const error = (cause: unknown) => EngineError.make({ cause });

// Bad data fails with EngineError, and unavailable storage with StorageError.
const dataErrors = Effect.mapError((e: Failure) => {
  if (Predicate.isTagged(e, "ViewError")) {
    return error(e.cause);
  }

  return Predicate.isTagged(e, "SchemaError") ? error(e) : e;
});

// A physical call with the reply to each of its members, in order. Any of them can ask
// for children: a report may answer a batch leased before the function was redeployed.
type Answered = {
  readonly physicalCallId: string;
  readonly replyAt: (index: number) => PhysicalCall.Reply | undefined;
};

type Engine = {
  storage: Storage["Service"];
  assignments: Assignments;
  observers: readonly Observer[];
  usageObservers: typeof UsageObservers.Service;
  resources: PipelinePlan.Resources;
  scope: Scope.Scope;
  exclusive: <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  wake: Effect.Effect<void>;
  stopped: Effect.Effect<never, EngineError>;
  retry: (id: string) => Retry;
};

/** Runs one pipeline's transitions and wakes readers after each commit. */
export const make = Effect.fnUntraced(function* (pipeline: Pipeline.LogicalPlan, engine: Engine) {
  const outboxes = new Map(pipeline.outboxes.map((outbox) => [outbox.id, outbox]));
  const retry = (id: string) => outboxes.get(id)?.retry ?? engine.retry(id);

  const {
    storage,
    assignments: { reserve, close },
    observers,
  } = engine;

  // The logical calls each running finite query waits for.
  const reads = new Map<symbol, readonly string[]>();

  const withWriterLock = <A, E>(work: Effect.Effect<A, E>) =>
    work.pipe(engine.exclusive, EngineError.refail);

  const signal = yield* revision;
  const follow = Effect.andThen(notify(signal), engine.wake);

  // Read the revision under the writer lock so no commit can slip between the
  // last check and the wait. Release the lock before waiting for that commit.
  const untilReady = <A, E>(step: Effect.Effect<Option.Option<A>, E>) =>
    Effect.gen(function* () {
      const check = engine.exclusive(
        Effect.all([step, SubscriptionRef.get(signal)], { concurrency: 1 }),
      );

      for (;;) {
        const [result, seen] = yield* check;

        if (Option.isSome(result)) {
          return result.value;
        }

        yield* changed(signal, seen);
      }
    }).pipe(Effect.raceFirst(engine.stopped));

  const plan = yield* PipelinePlan.withHistory(storage, pipeline, engine.resources);
  const { histories, order } = plan;

  const history = yield* storage.openPipeline(pipeline.name, plan.tables, plan.resourceHistory);

  const installed = order.flatMap(({ levels }) => levels.flat());

  for (const view of order.flatMap(({ view, levels }) => [
    view,
    ...levels.flat().map((uses) => uses.view),
  ])) {
    yield* storage.defineView(view);
  }

  // The queued logical calls that nothing in the pipeline needs. None of them starts, and
  // no insert waits for one. One that has started runs to its end.
  const listIdleLogicalCalls = Effect.gen(function* () {
    const idle = yield* history.listIdleLogicalCalls(installed.map(({ view }) => view));
    const needed = new Set([...reads.values()].flat());
    return idle.filter((id) => !needed.has(id));
  });

  // Tells observers about a physical call that this pipeline started or finished.
  const report = (running: PhysicalCall.Running, outcome?: PhysicalCall.Outcome) =>
    emit(observers, pipeline.name, running, outcome);

  const historyOf = (id: string) => histories.get(id)!;

  // The live error behind each `Stopped` status. Reopening ends both.
  const stops = new Map<string, EngineError>();

  const holding =
    (ids: readonly string[], error: EngineError) =>
    <A, E>(step: Effect.Effect<A, E>) =>
      Effect.tap(step, () =>
        Effect.sync(() => {
          for (const id of ids) {
            stops.set(id, error);
          }
        }),
      );

  // Why these logical calls can't finish before the pipeline is reopened, if they can't.
  const stoppedBy = Effect.fnUntraced(function* (ids: readonly string[]) {
    if (!stops.size || !ids.length) {
      return undefined;
    }

    const stop = yield* history.getBlockingStoppedLogicalCall(ids);
    return stop && stops.get(stop);
  });

  // Creates logical calls and deliveries in one transaction, in the order it needs them.
  const creating = Effect.gen(function* () {
    const readyAt = yield* Clock.currentTimeMillis;
    const span = yield* Effect.option(Effect.currentSpan);

    const trace = Option.getOrUndefined(
      Option.map(span, ({ traceId, spanId, sampled }) => ({ traceId, spanId, sampled })),
    );

    // Equal keys share a logical call. One from an earlier position moves it there, so that
    // input waits for it.
    const create = Effect.fnUntraced(function* (
      uses: readonly (FunctionUse & { readonly logicalCallId: string })[],
      since: number | undefined,
    ) {
      const created = yield* Effect.forEach(
        uses,
        ({ logicalCallId, functionId, key, input }) =>
          Effect.map(historyOf(functionId).input.encode(input), (input) => ({
            logicalCallId,
            memoKey: key,
            functionId,
            input,
          })),
        { concurrency: 1 },
      );

      return yield* history.createLogicalCalls(created, since, readyAt, trace);
    });

    return {
      need: (uses: readonly FunctionUse[], since: number | undefined) =>
        create(
          uses.map((use) => ({ ...use, logicalCallId: SecureRandom.uuidV4Unsafe() })),
          since,
        ),
      deliver: (functionId: string, changes: readonly unknown[]) => {
        const deliveryId = SecureRandom.uuidV4Unsafe();
        const input = { deliveryId, changes };
        return create(
          [{ logicalCallId: deliveryId, functionId, key: deliveryId, input }],
          undefined,
        );
      },
    };
  });

  type Creating = Effect.Success<typeof creating>;

  // Creates the children that a suspended logical call requested and links them to it.
  const bind = Effect.fnUntraced(function* (
    parent: LogicalCallRow,
    physicalCallId: string,
    reply: typeof Suspended.Type,
    need: Creating["need"],
  ) {
    const { logicalCallId, functionId, since } = parent;
    const requested = yield* Replay.requested(reply, plan.functions);

    const children = yield* Effect.forEach(
      requested,
      ({ functionId, input }) =>
        Effect.map(storage.listRows(plan.memoKey(functionId, input)), ([found]) => ({
          functionId,
          key: found!.key,
          input,
        })),
      { concurrency: 1 },
    );

    yield* need(children, since ?? undefined);

    // Keeps request order even when different inputs share a child.
    yield* history.createRequests(
      logicalCallId,
      physicalCallId,
      reply.requests.map(({ input }, index) => ({ memoKey: children[index]!.key, input })),
    );

    if (yield* history.checkCycle(logicalCallId)) {
      return yield* error(`Cyclic logical call to ${functionId}`);
    }
  });

  // An indeterminate child settles its parents, and theirs in turn. A stopped child
  // leaves them suspended, so they can continue after a reopen.
  const abandon = Effect.gen(function* () {
    const parents = yield* history.listAbandonedLogicalCalls;

    yield* history.updateLastAttempts(
      parents.map(({ logicalCallId }) => ({ logicalCallId, status: "Indeterminate" })),
    );

    return parents;
  });

  // Records what the installed queries make of this transaction's writes.
  const publish = Effect.fnUntraced(function* (
    { need, deliver }: Creating,
    since: number | undefined,
  ) {
    // Registration orders each query after the logical calls whose history it reads.
    for (const { view, levels, outbox } of order) {
      for (const uses of levels.flat()) {
        const missing = yield* history.listMissingLogicalCalls(uses.view);

        if (missing.length) {
          yield* need(
            missing.map((use) => ({ ...use, functionId: uses.functionId })),
            since,
          );
        }
      }

      // Also refuses an answer that leaves a view impossible to compute.
      const rows = yield* storage.listRows(view);

      if (outbox !== undefined) {
        const current = yield* Outbox.encodeRows(view.query, rows);
        const found = yield* history.listUndeliveredChanges(outbox, current);
        const changes = Outbox.changes(view.query, found);

        if (changes.length) {
          yield* deliver(outbox, changes);
        }
      }
    }
  });

  // Applies one transition with everything that follows from it: new
  // logical calls and deliveries.
  const advance = Effect.fnUntraced(function* ({
    logicalCalls = [],
    lost = false,
    answered,
    position,
  }: {
    // The logical calls that this transition started, ended or stopped.
    logicalCalls?: readonly LogicalCallRow[];
    // Whether one of them will never have a known result.
    lost?: boolean;
    answered?: Answered | undefined;
    position?: number;
  }) {
    const create = yield* creating;
    let suspended = false;

    for (const [index, parent] of logicalCalls.entries()) {
      const reply = answered?.replyAt(index);

      if (answered && Predicate.isTagged(reply, "Suspended")) {
        yield* bind(parent, answered.physicalCallId, reply, create.need);
        suspended = true;
      }
    }

    // Only these can leave a parent waiting for a child with no known result.
    const abandoned = lost || suspended ? yield* abandon : [];
    const causes = [...logicalCalls, ...abandoned];

    // A worker can answer logical calls from several inputs together. Everything that
    // follows counts toward the earliest, so none of them stops waiting too soon.
    const earliest = Math.min(...causes.map(({ since }) => since ?? Infinity));
    yield* publish(create, position ?? (Number.isFinite(earliest) ? earliest : undefined));
  });

  // Creates the logical calls that a finite query uses, which have no input position. Installed
  // queries can read their history.
  const request = Effect.fnUntraced(function* (uses: readonly FunctionUse[]) {
    const create = yield* creating;
    const ids = yield* create.need(uses, undefined);
    yield* publish(create, undefined);
    return ids;
  });

  const commit = <A>(step: Effect.Effect<A, Failure, Transaction>) =>
    storage.transaction(step).pipe(dataErrors);

  // The logical calls without a final outcome that these uses of a finite query need, and
  // whether it created any of them.
  const waitFor = Effect.fnUntraced(function* (level: readonly PipelinePlan.Uses[]) {
    const needs: string[] = [];
    const missing: FunctionUse[] = [];

    for (const { functionId, view } of level) {
      const unanswered = yield* history.listUnansweredUses(view);
      needs.push(...unanswered.pending);
      missing.push(...unanswered.missing.map((use) => ({ functionId, ...use })));
    }

    if (missing.length) {
      const ids = yield* commit(request(missing));
      needs.push(...ids);
    }

    return { needs, created: missing.length > 0 };
  });

  // Records how each attempt of a physical call ended, and whether any will never have a
  // known result.
  const end = Effect.fnUntraced(function* (
    { functionId, physicalCallId, attempts }: PhysicalCall.Running,
    at: number,
    outcome: PhysicalCall.Outcome,
  ) {
    const { output, error } = historyOf(functionId);

    const ended = yield* Effect.forEach(
      attempts,
      Effect.fnUntraced(function* ({ attempt }, index) {
        const reply = PhysicalCall.replyAt(outcome, index);
        const settled = LogicalCall.settle(attempt, reply, retry(functionId), at);

        if (!Result.isResult(reply)) {
          return settled;
        }

        const result = yield* Result.isSuccess(reply)
          ? output.encode(reply.success)
          : error.encode(reply.failure);

        return { ...settled, result };
      }),
      { concurrency: 1 },
    );

    const completedAt = PhysicalCall.Outcome.$is("Replied")(outcome) ? at : undefined;
    yield* history.updatePhysicalCall(physicalCallId, completedAt, ended);
    return ended.some(isLost);
  });

  const isLost = ({ status, retryAt }: LogicalCall.Settled) =>
    status === "Indeterminate" && retryAt === undefined;

  const membersOf = ({ attempts }: PhysicalCall.Running) =>
    attempts.map(({ logicalCallId }) => logicalCallId);

  const stopReason = ({ cause }: EngineError) => Inspectable.toStringUnknown(cause, 0);

  const finish = (
    running: PhysicalCall.Running,
    outcome: PhysicalCall.Outcome,
    at: number,
    completion?: { readonly lease: Lease; readonly exit: Schema.Json | undefined },
  ) =>
    commit(
      Effect.gen(function* () {
        const { functionId, physicalCallId } = running;
        const { outbox } = historyOf(functionId);
        const known = outbox ? Outbox.diagnostic(outcome) : outcome;

        if (completion) {
          yield* close(completion.lease, completion.exit);
        }

        const ids = membersOf(running);
        const lost = yield* end(running, at, known);

        if ("usage" in known && known.usage) {
          for (const [resource, entries] of Map.groupBy(known.usage, (entry) => entry.resource)) {
            const { observations } = plan.resourceHistory.get(resource)!;

            yield* storage.createRows(
              observations,
              entries.map(({ amount }, sequence) => ({ physicalCallId, sequence, amount })),
            );
          }
        }

        // Its logical calls can't go on until the pipeline reopens.
        if (PhysicalCall.Outcome.$is("Rejected")(known)) {
          yield* history.setStopReason(ids, stopReason(known.error));
          return yield* advance({ logicalCalls: yield* history.listLogicalCallsById(ids) });
        }

        return yield* advance({
          logicalCalls: yield* history.listLogicalCallsById(ids),
          lost,
          answered: {
            physicalCallId,
            replyAt: (index) => PhysicalCall.replyAt(known, index),
          },
        });
      }),
    ).pipe(
      PhysicalCall.Outcome.$is("Rejected")(outcome)
        ? holding(membersOf(running), outcome.error)
        : Function.identity,
    );

  // The attempts that can start now, in order.
  const listReady = Effect.fnUntraced(function* (now: number) {
    if (!histories.size) {
      return [];
    }

    const idle = yield* listIdleLogicalCalls;
    return yield* history.listReadyAttempts(idle, now);
  }, EngineError.refail);

  const getNextDueTime = (now: number) => EngineError.refail(history.getNextDueTime(now));

  // Whether these attempts can all still start under the same numbers.
  const canStart = Effect.fnUntraced(function* (attempts: readonly PhysicalCall.Attempt[]) {
    const ready = yield* Effect.flatMap(Clock.currentTimeMillis, listReady);
    const numbers = new Map(ready.map(({ logicalCallId, attempt }) => [logicalCallId, attempt]));
    return attempts.every(({ logicalCallId, attempt }) => numbers.get(logicalCallId) === attempt);
  });

  const attempt = Effect.fnUntraced(function* (row: Ready) {
    const { logicalCallId, attempt, readyAt, trace } = row;
    const { outbox, input } = historyOf(row.functionId);
    const next = { logicalCallId, input: yield* input.decode(row.input), attempt, readyAt, trace };

    // A queued logical call has requested nothing yet, and a delivery never can.
    if (row.status === "Queued" || outbox) {
      return next;
    }

    const results = yield* history.listRequestResults(logicalCallId);
    return results.length ? { ...next, results } : next;
  }, EngineError.refail);

  const awaitThrough = Effect.fnUntraced(
    function* (position: number) {
      if (!histories.size) {
        return Option.some(undefined);
      }

      const idle = yield* listIdleLogicalCalls;
      const found = yield* history.listUnfinishedLogicalCallsThrough(position, idle);

      if (found.length && !stops.size) {
        return Option.none();
      }

      // An input waits for whatever it would ask for alone, even when a later one
      // asked first.
      for (const { view } of installed) {
        const shared = yield* history
          .listUnfinishedLogicalCallsByKey(plan.through(view, position), idle)
          .pipe(
            // The pipeline may never have been in this state, so it can't fail there.
            Effect.catchTag("ViewError", () => Effect.succeed([])),
          );

        found.push(...shared);
      }

      const failure = yield* stoppedBy(found);

      if (failure) {
        return yield* failure;
      }

      return found.length ? Option.none() : Option.some(undefined);
    },
    EngineError.refail,
    untilReady,
  );

  const getLastPosition = history.getLastPosition(
    Array.from(plan.inboxes.values(), ({ keys }) => keys),
  );

  const submit = Effect.fn(`${pipeline.name}.submit`, { captureStackTrace: false })(function* (
    query: Query<Fields>,
  ) {
    const reason = PipelinePlan.invalid(plan, query);

    if (reason !== undefined) {
      return yield* error(reason);
    }

    const position = yield* getLastPosition;
    const { steps, result } = plan.finite(query, position);

    const read = Symbol();

    const step = Effect.gen(function* () {
      reads.delete(read);

      for (const { pin, levels } of steps) {
        yield* pin(storage);

        for (const level of levels) {
          const { needs, created } = yield* waitFor(level);

          if (needs.length) {
            reads.set(read, needs);

            // A finite query can make an existing idle logical call eligible again.
            yield* created ? follow : engine.wake;
            const failure = yield* stoppedBy(needs);

            if (failure) {
              return yield* failure;
            }

            return Option.none();
          }
        }
      }

      return yield* Effect.asSome(storage.listRows(result));
    }).pipe(
      // A result that doesn't fit the query's schema is the caller's mistake, which
      // evaluations report apart from an engine failure.
      Effect.mapError((e) => {
        const cause = Predicate.isTagged(e, "ViewError") ? e.cause : e;
        return Schema.isSchemaError(cause) || Schema.is(EngineError)(cause) ? cause : error(cause);
      }),
    );

    return yield* untilReady(step).pipe(
      Effect.ensuring(
        Effect.andThen(
          Effect.sync(() => reads.delete(read)),
          engine.wake,
        ),
      ),
      Effect.forkIn(engine.scope),
    );
  });

  const accept = (inbox: string, rows: readonly Pipeline.Input[]) =>
    commit(
      Effect.gen(function* () {
        const target = plan.inboxes.get(inbox);

        if (!target) {
          return yield* error(`Unknown inbox: ${inbox}`);
        }

        yield* Effect.try({ try: () => encode(rows), catch: error });
        const last = yield* getLastPosition;
        const position = last + 1;

        const known = yield* history.listInputPositions(
          target.keys,
          rows.map(({ key }) => key ?? null),
        );

        const accepted = new Map(known.map(({ place, since }) => [place, since]));
        const keys = new Set<string>();
        let latest: number | undefined;
        const added: ReturnType<typeof target.row>[] = [];

        for (const [place, { key, value }] of rows.entries()) {
          const earlier = accepted.get(place);

          if (earlier !== undefined) {
            latest = Math.max(latest ?? 0, earlier);
            continue;
          }

          if (key !== undefined) {
            if (keys.has(key)) {
              continue;
            }

            keys.add(key);
          }

          added.push(target.row(position, added.length, key, value));
        }

        // A replay can span several commits. Waiting through the latest covers
        // every requested record without picking up unrelated later work.
        if (!added.length && latest !== undefined) {
          return { since: latest, created: false };
        }

        // Even an empty insert can produce a first result, such as count() = 0.
        yield* storage.createRows(target.table, added);
        const since = added.length ? position : last;
        yield* advance({ position: since });
        return { since, created: true };
      }),
    ).pipe(EngineError.refail);

  const recover = commit(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      yield* history.setFunctions(
        Array.from(histories.values(), ({ id, outbox }) => ({ id, outbox })),
      );

      yield* plan.registerResources;

      const recoverable = yield* history.listRecoverableLogicalCalls;
      const interrupted = yield* history.listInterruptedPhysicalCalls;
      const recovered: LogicalCallRow[] = [...recoverable];
      const ended: (LogicalCall.Settled & { readonly logicalCallId: string })[] = [];
      let lost = false;

      // Applies the current retry policy, which can differ from the one before.
      for (const { functionId, logicalCallId, attempt, attemptStatus } of recoverable) {
        if (attemptStatus === "Failed" || attemptStatus === "Indeterminate") {
          const next = LogicalCall.again(attempt, attemptStatus, retry(functionId), now);
          ended.push({ ...next, logicalCallId });
          lost ||= isLost(next);
        }
      }

      yield* history.updateLastAttempts(ended);
      yield* history.deleteStopReasons;

      for (const running of interrupted) {
        lost = (yield* end(running, now, PhysicalCall.Outcome.Unknown())) || lost;
        recovered.push(...(yield* history.listLogicalCallsById(membersOf(running))));
      }

      if (recovered.length) {
        yield* advance({ logicalCalls: recovered, lost });
      }

      return interrupted;
    }),
  ).pipe(
    Effect.flatMap(
      Effect.forEach((running) => report(running, PhysicalCall.Outcome.Unknown()), {
        concurrency: 1,
        discard: true,
      }),
    ),
    EngineError.refail,
  );

  const find = (physicalCallId: string) =>
    EngineError.refail(history.getRunningPhysicalCall(physicalCallId));

  const start = (physicalCall: PhysicalCall.Running, grant: Grant) =>
    commit(
      Effect.gen(function* () {
        yield* reserve(grant);
        yield* history.createPhysicalCall(physicalCall);
        const ids = membersOf(physicalCall);
        yield* advance({ logicalCalls: yield* history.listLogicalCallsById(ids) });
      }),
    ).pipe(Effect.andThen(report(physicalCall)), Effect.andThen(follow), EngineError.refail);

  const stop = (ids: readonly string[], error: EngineError) =>
    commit(
      Effect.gen(function* () {
        yield* history.setStopReason(ids, stopReason(error));
        yield* advance({ logicalCalls: yield* history.listLogicalCallsById(ids) });
      }),
    ).pipe(holding(ids, error), Effect.andThen(follow), EngineError.refail);

  const settle = (...[running, outcome, at, completion]: Parameters<typeof finish>) =>
    finish(running, outcome, at, completion).pipe(
      Effect.as(outcome),
      Effect.catchTag("EngineError", (error) =>
        Effect.gen(function* () {
          const rejected = PhysicalCall.Outcome.Rejected({
            error,
            ...("usage" in outcome && outcome.usage && { usage: outcome.usage }),
          });

          yield* finish(running, rejected, at, completion);
          return rejected;
        }),
      ),
      Effect.flatMap((committed) => {
        if ("usage" in committed) {
          for (const entry of committed.usage ?? []) {
            for (const observe of engine.usageObservers) {
              observe({ ...entry, physicalCallId: running.physicalCallId });
            }
          }
        }

        return report(running, committed);
      }),
      Effect.andThen(follow),
      EngineError.refail,
    );

  const snapshot = (id: string) => {
    const installed = plan.views.get(id);
    return installed
      ? storage.listRows(installed.view).pipe(EngineError.refail)
      : Effect.fail(error(`Unknown view: ${id}`));
  };

  const subscribe = (id: string) => {
    const installed = plan.views.get(id);
    return installed
      ? storage.watchRows(installed.view).pipe(Stream.mapError(error))
      : Stream.fail(error(`Unknown view: ${id}`));
  };

  yield* recover;

  const send = Effect.fnUntraced(function* (inbox: string, rows: readonly Pipeline.Input[]) {
    const { since, created } = yield* accept(inbox, rows);

    if (created) {
      yield* follow;
    }

    return Object.assign(awaitThrough(since), {
      id: `${inbox}/${since}`,
    });
  });

  const operations = {
    send: (inbox, rows) => withWriterLock(send(inbox, rows)),
    submit: (query) => Effect.map(withWriterLock(submit(query)), Fiber.join),
    snapshot,
    subscribe,
  } satisfies Pipeline.Encoded;

  return {
    plan: pipeline,
    listReady,
    getNextDueTime,
    listRunningPhysicalCalls: history.listRunningPhysicalCalls,
    canStart,
    attempt,
    find,
    start,
    stop,
    settle,
    operations,
  };
});
