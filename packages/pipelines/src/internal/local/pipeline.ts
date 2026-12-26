import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Function from "effect/Function";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { EngineError } from "../engine.ts";
import * as PhysicalCall from "../execution/attempt.ts";
import type { Retry } from "../execution/call.ts";
import * as LogicalCall from "../execution/call.ts";
import type { Suspended } from "../execution/replay.ts";
import * as Replay from "../execution/replay.ts";
import * as Outbox from "../outbox.ts";
import type { Fields, Query } from "../query/query.ts";
import { encode } from "../query/value.ts";
import { emit, type Observer } from "../registration/pipeline.ts";
import type * as Pipeline from "../registration/pipeline.ts";
import * as PipelinePlan from "../registration/plan.ts";
import type { Lease } from "../storage/assignments.ts";
import type { Call, Ready, Use } from "../storage/history.ts";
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

  // The calls each running finite query waits for.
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

  const plan = yield* Effect.fromResult(PipelinePlan.make(pipeline));
  const { histories, order } = plan;

  const history = yield* storage.openPipeline(pipeline.name, plan.tables);

  const installed = order.flatMap(({ levels }) => levels.flat());

  for (const view of order.flatMap(({ view, levels }) => [
    view,
    ...levels.flat().map((uses) => uses.view),
  ])) {
    yield* storage.defineView(view);
  }

  // The queued calls that nothing in the pipeline needs. None of them starts, and no
  // insert waits for one. A call that has started runs to its end.
  const listIdleCalls = Effect.gen(function* () {
    const idle = yield* history.listIdleCalls(installed.map(({ view }) => view));
    const needed = new Set([...reads.values()].flat());
    return idle.filter((id) => !needed.has(id));
  });

  // Tells observers about a physical call that this pipeline started or finished.
  const report = (call: PhysicalCall.Running, outcome?: PhysicalCall.Outcome) =>
    emit(observers, pipeline.name, call, outcome);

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

  // Why these calls can't finish before the pipeline is reopened, if they can't.
  const stoppedBy = Effect.fnUntraced(function* (ids: readonly string[]) {
    if (!stops.size || !ids.length) {
      return undefined;
    }

    const stop = yield* history.getBlockingStoppedCall(ids);
    return stop && stops.get(stop);
  });

  const decide = Effect.fnUntraced(function* (id: string, decision: LogicalCall.Decision) {
    const status = yield* historyOf(id).status.encode(decision.status);
    yield* history.setDecision(decision, status);
  });

  // Creates calls and deliveries in one transaction, numbered in the order it needs them.
  const creating = Effect.fnUntraced(function* (position?: number) {
    const last = yield* history.getClock;
    let { nextSequence } = last;

    // Even an empty insert can produce a first result, such as count() = 0.
    // Advance the input before reading the changes that outboxes will deliver.
    if (position !== undefined) {
      yield* history.setClock(position, nextSequence);
    }

    const readyAt = yield* Clock.currentTimeMillis;
    const span = yield* Effect.option(Effect.currentSpan);

    const trace = Option.getOrUndefined(
      Option.map(span, ({ traceId, spanId, sampled }) => ({ traceId, spanId, sampled })),
    );

    const create = Effect.fnUntraced(function* (
      functionId: string,
      logicalCallId: string,
      { key, input }: Use,
      since: number | undefined,
    ) {
      yield* history.createCall({
        logicalCallId,
        memoKey: key,
        functionId,
        sequence: nextSequence++,
        input: yield* historyOf(functionId).input.encode(input),
        since,
        readyAt,
        trace,
      });
    });

    return {
      // The first use of a key creates its call. One from an earlier position moves it
      // there, so that input waits for it.
      need: Effect.fnUntraced(function* (functionId: string, use: Use, since: number | undefined) {
        const existing = yield* history.getCallByKey(use.key);

        if (!existing) {
          const logicalCallId = SecureRandom.uuidV4Unsafe();
          yield* create(functionId, logicalCallId, use, since);
          return logicalCallId;
        }

        if (since !== undefined && since < (existing.since ?? Infinity)) {
          yield* history.updateCallPosition(existing.logicalCallId, since);
        }

        return existing.logicalCallId;
      }),
      deliver: Effect.fnUntraced(function* (outbox: string, changes: readonly unknown[]) {
        const deliveryId = SecureRandom.uuidV4Unsafe();
        const use = { key: deliveryId, input: { deliveryId, changes } };
        yield* create(outbox, deliveryId, use, undefined);
      }),
      finish: Effect.suspend(() =>
        nextSequence === last.nextSequence
          ? Effect.void
          : history.setClock(position ?? last.position, nextSequence),
      ),
    };
  });

  type Creating = Effect.Success<ReturnType<typeof creating>>;

  // Creates the children that a suspended call requested and links them to it.
  const bind = Effect.fnUntraced(function* (
    parent: Call,
    physicalCallId: string,
    reply: typeof Suspended.Type,
    need: Creating["need"],
  ) {
    const { logicalCallId, functionId, since } = parent;
    const children: string[] = [];

    for (const { functionId, input } of yield* Replay.requested(reply, plan.functions)) {
      const [found] = yield* storage.listRows(plan.memoKey(functionId, input));
      const child = yield* need(functionId, { key: found!.key, input }, since ?? undefined);
      children.push(child);
    }

    if (yield* history.checkCycle(logicalCallId, children)) {
      return yield* error(`Cyclic call to ${functionId}`);
    }

    const previous = yield* history.countRequests(logicalCallId);

    // Keeps request order even when different inputs share a child.
    for (const [index, request] of reply.calls.entries()) {
      yield* history.createRequest({
        parentLogicalCallId: logicalCallId,
        sequence: previous + index,
        physicalCallId,
        childLogicalCallId: children[index]!,
        request,
      });
    }
  });

  // An indeterminate child settles its parents, and theirs in turn. A stopped child
  // leaves them suspended, so they can continue after a reopen.
  const abandon = Effect.gen(function* () {
    const parents = yield* history.listAbandonedCalls;

    for (const parent of parents) {
      yield* decide(parent.functionId, LogicalCall.abandon(parent));
    }

    return parents;
  });

  // Records what the installed queries make of this transaction's writes.
  const publish = Effect.fnUntraced(function* (
    { need, deliver }: Creating,
    since: number | undefined,
  ) {
    // Registration orders each query after the calls whose history it reads.
    for (const { view, levels, outbox } of order) {
      for (const uses of levels.flat()) {
        for (const use of yield* history.listMissingCalls(uses.view)) {
          yield* need(uses.functionId, use, since);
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

  // Applies one transition with everything that follows from it: new calls
  // and deliveries.
  const advance = Effect.fnUntraced(function* ({
    calls = [],
    lost = false,
    answered,
    position,
  }: {
    // The calls that this transition started, ended or decided.
    calls?: readonly Call[];
    // Whether one of them will never have a known result.
    lost?: boolean;
    answered?: Answered | undefined;
    position?: number;
  }) {
    const create = yield* creating(position);
    let suspended = false;

    for (const [index, parent] of calls.entries()) {
      const reply = answered?.replyAt(index);

      if (answered && Predicate.isTagged(reply, "Suspended")) {
        yield* bind(parent, answered.physicalCallId, reply, create.need);
        suspended = true;
      }
    }

    // Only these can leave a parent waiting for a child with no known result.
    const abandoned = lost || suspended ? yield* abandon : [];
    const causes = [...calls, ...abandoned];

    // A worker can answer calls from several inputs together. Everything that
    // follows counts toward the earliest, so none of them stops waiting too soon.
    const earliest = Math.min(...causes.map(({ since }) => since ?? Infinity));
    yield* publish(create, position ?? (Number.isFinite(earliest) ? earliest : undefined));
    yield* create.finish;
  });

  // Creates the calls that a finite query uses, which have no input position. Installed
  // queries can read their history.
  const request = Effect.fnUntraced(function* (
    uses: readonly (Use & { readonly functionId: string })[],
  ) {
    const create = yield* creating();

    const calls = yield* Effect.forEach(
      uses,
      ({ functionId, ...use }) => create.need(functionId, use, undefined),
      { concurrency: 1 },
    );

    yield* publish(create, undefined);
    yield* create.finish;
    return calls;
  });

  const commit = <A>(step: Effect.Effect<A, Failure, Transaction>) =>
    storage.transaction(step).pipe(dataErrors);

  // The calls without a final outcome that these uses of a finite query need, and
  // whether it created any of them.
  const waitFor = Effect.fnUntraced(function* (level: readonly PipelinePlan.Uses[]) {
    const needs: string[] = [];
    const missing: (Use & { readonly functionId: string })[] = [];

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

  // Decides what follows for some calls, and records everything that comes of it.
  const move = Effect.fnUntraced(function* (
    calls: readonly Call[],
    next: (call: Call, index: number) => LogicalCall.Decision | undefined,
    answered?: Answered,
  ) {
    const decisions = calls.map(next);

    for (const [index, decision] of decisions.entries()) {
      if (decision) {
        yield* decide(calls[index]!.functionId, decision);
      }
    }

    const lost = decisions.some((decision) => decision && isLost(decision));
    yield* advance({ calls, lost, answered });
  });

  // Records how a physical call ended for each of its members.
  const end = Effect.fnUntraced(function* (call: PhysicalCall.PhysicalCall) {
    const results = yield* Effect.forEach(
      call.calls,
      ({ result }) =>
        Option.match(result, {
          onNone: () => Effect.succeed(null),
          onSome: historyOf(call.functionId).result.encode,
        }),
      { concurrency: 1 },
    );

    yield* history.updatePhysicalCall(call, results);
  });

  const isLost = ({ status }: LogicalCall.Decision) => Predicate.isTagged(status, "Indeterminate");

  const membersOf = ({ calls }: PhysicalCall.Running) =>
    calls.map(({ logicalCallId }) => logicalCallId);

  const finish = (
    running: PhysicalCall.Running,
    outcome: PhysicalCall.Outcome,
    at: number,
    completion?: { readonly lease: Lease; readonly exit: Schema.Json | undefined },
  ) =>
    commit(
      Effect.gen(function* () {
        const { functionId: id, physicalCallId } = running;
        const { outbox } = historyOf(id);
        const known = outbox ? Outbox.diagnostic(outcome) : outcome;

        if (completion) {
          yield* close(completion.lease, completion.exit);
        }

        yield* end(PhysicalCall.finish(running, known, at));
        const calls = yield* history.listCallsById(membersOf(running));

        if (PhysicalCall.Outcome.$is("Rejected")(known)) {
          return yield* move(calls, (call) => LogicalCall.stop(call, known.error));
        }

        const replyAt = (index: number) => PhysicalCall.replyAt(known, index);

        return yield* move(
          calls,
          (call, index) => LogicalCall.settle(call, replyAt(index), retry(id), at),
          { physicalCallId, replyAt },
        );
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

    const idle = yield* listIdleCalls;
    return yield* history.listReadyAttempts(idle, now);
  }, EngineError.refail);

  const getNextDueTime = (now: number) => EngineError.refail(history.getNextDueTime(now));

  // Whether these attempts can all still start under the same numbers.
  const canStart = Effect.fnUntraced(function* (attempts: readonly PhysicalCall.Attempt[]) {
    const ready = yield* Effect.flatMap(Clock.currentTimeMillis, listReady);
    const numbers = new Map(ready.map((call) => [call.logicalCallId, call.attempt]));
    return attempts.every((call) => numbers.get(call.logicalCallId) === call.attempt);
  });

  const attempt = Effect.fnUntraced(function* (row: Ready) {
    const { logicalCallId, attempt, readyAt, trace } = row;
    const { outbox, input } = historyOf(row.functionId);
    const next = { logicalCallId, input: yield* input.decode(row.input), attempt, readyAt, trace };

    // A queued call has requested nothing yet, and a delivery never can.
    if (row.state === "Queued" || outbox) {
      return next;
    }

    const recorded = yield* history.listRequestResults(logicalCallId);
    const results = yield* Replay.results(recorded);
    return results.length ? { ...next, results } : next;
  }, EngineError.refail);

  const awaitThrough = Effect.fnUntraced(
    function* (position: number) {
      if (!histories.size) {
        return Option.some(undefined);
      }

      const idle = yield* listIdleCalls;
      const found = yield* history.listUnfinishedCallsThrough(position, idle);

      if (found.length && !stops.size) {
        return Option.none();
      }

      // An input waits for whatever it would ask for alone, even when a later one
      // asked first.
      for (const { view } of installed) {
        const shared = yield* history
          .listUnfinishedCallsByKey(plan.through(view, position), idle)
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

  const submit = Effect.fn(`${pipeline.name}.submit`, { captureStackTrace: false })(function* (
    query: Query<Fields>,
  ) {
    const reason = PipelinePlan.invalid(plan, query);

    if (reason !== undefined) {
      return yield* error(reason);
    }

    const { position } = yield* history.getClock;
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

            // A finite query can make an existing idle call eligible again.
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
        const { position } = yield* history.getClock;
        const receipt = { id: SecureRandom.uuidV4Unsafe(), since: position + 1 };
        let latest: typeof receipt | undefined;
        const added: ReturnType<typeof target.row>[] = [];

        for (const { key, value } of rows) {
          if (key !== undefined) {
            const accepted = yield* history.getInputReceipt(inbox, key);

            if (accepted) {
              if (!latest || accepted.since > latest.since) {
                latest = accepted;
              }

              continue;
            }

            yield* history.createInputReceipt(inbox, key, receipt.id, receipt.since);
          }

          added.push(target.row(receipt.since, added.length, value));
        }

        // A replay can span several commits. Waiting through the latest covers
        // every requested record without picking up unrelated later work.
        if (!added.length && latest) {
          return { receipt: latest, created: false };
        }

        yield* storage.createRows(target.table, added);
        yield* advance({ position: receipt.since });
        return { receipt, created: true };
      }),
    ).pipe(EngineError.refail);

  const recover = commit(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const calls: Call[] = [];
      let lost = false;

      yield* history.setFunctions(
        Array.from(histories.values(), ({ id, outbox }) => ({ id, outbox })),
      );

      // Applies the current retry policy, which can replace an earlier decision.
      const again = Effect.fnUntraced(function* (
        call: Call,
        last: { readonly reply: PhysicalCall.Reply | undefined } | undefined,
      ) {
        const { functionId: id, logicalCallId } = call;
        const next = last && LogicalCall.settle(call, last.reply, retry(id), now);
        yield* next ? decide(id, next) : history.deleteDecision(logicalCallId);
        lost ||= next !== undefined && isLost(next);
        calls.push(call);
      });

      const decided = yield* history.listRecoverableCalls;
      const interrupted = yield* history.listInterruptedPhysicalCalls;

      for (const running of interrupted) {
        yield* end({ ...running, status: "indeterminate" });

        for (const call of yield* history.listCallsById(membersOf(running))) {
          yield* again(call, { reply: undefined });
        }
      }

      for (const { physical, result, ...call } of decided) {
        if (result !== null) {
          const reply = yield* historyOf(call.functionId).result.decode(result);
          yield* again(call, { reply });
        } else {
          // A call that suspended or never started needs no decision, but one that lost
          // its reply does.
          yield* again(call, physical === "indeterminate" ? { reply: undefined } : undefined);
        }
      }

      if (calls.length) {
        yield* advance({ calls, lost });
      }

      return interrupted;
    }),
  ).pipe(
    Effect.flatMap(
      Effect.forEach((call) => report(call, PhysicalCall.Outcome.Unknown()), {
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
        const calls = yield* history.listCallsById(membersOf(physicalCall));
        yield* advance({ calls });
      }),
    ).pipe(Effect.andThen(report(physicalCall)), Effect.andThen(follow), EngineError.refail);

  const stop = (ids: readonly string[], error: EngineError) =>
    commit(
      Effect.flatMap(history.listCallsById(ids), (calls) =>
        move(calls, (call) => LogicalCall.stop(call, error)),
      ),
    ).pipe(holding(ids, error), Effect.andThen(follow), EngineError.refail);

  const settle = (...[running, outcome, at, completion]: Parameters<typeof finish>) =>
    finish(running, outcome, at, completion).pipe(
      Effect.catchTag("EngineError", (error) =>
        finish(running, PhysicalCall.Outcome.Rejected({ error }), at, completion),
      ),
      Effect.andThen(report(running, outcome)),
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
    const { receipt, created } = yield* accept(inbox, rows);

    if (created) {
      yield* follow;
    }

    return Object.assign(awaitThrough(receipt.since), {
      id: receipt.id,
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
