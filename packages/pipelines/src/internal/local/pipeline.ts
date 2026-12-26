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

import {
  type Database,
  type DatabaseError,
  Transaction,
  type ViewError,
} from "../database/database.ts";
import { EngineError } from "../engine.ts";
import * as PhysicalCall from "../execution/attempt.ts";
import type { Retry } from "../execution/call.ts";
import * as LogicalCall from "../execution/call.ts";
import type { Suspended } from "../execution/replay.ts";
import * as Replay from "../execution/replay.ts";
import * as Work from "../execution/work.ts";
import * as Outbox from "../outbox.ts";
import type { Fields, Query } from "../query/query.ts";
import { encode } from "../query/value.ts";
import { emit, type Observer } from "../registration/pipeline.ts";
import type * as Pipeline from "../registration/pipeline.ts";
import * as PipelinePlan from "../registration/plan.ts";
import type { UsageObservers } from "../scheduling/resource.ts";
import { type Assignments, close, type Grant, type Lease, leases } from "./assignments.ts";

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

type Failure = EngineError | DatabaseError | ViewError | Schema.SchemaError;

const error = (cause: unknown) => EngineError.make({ cause });

// Bad data fails with EngineError, and an unavailable database with DatabaseError.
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
  db: Database["Service"];
  assignments: Assignments;
  observers: readonly Observer[];
  usageObservers: typeof UsageObservers.Service;
  resources: PipelinePlan.Resources;
  scope: Scope.Scope;
  exclusive: <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  wake: Effect.Effect<void>;
  stopped: Effect.Effect<never, EngineError>;
  retry: (id: string) => Retry;
  place: number;
};

/** Runs one pipeline's transitions and wakes readers after each commit. */
export const make = Effect.fnUntraced(function* (pipeline: Pipeline.LogicalPlan, engine: Engine) {
  const outboxes = new Map(pipeline.outboxes.map((outbox) => [outbox.id, outbox]));
  const retry = (id: string) => outboxes.get(id)?.retry ?? engine.retry(id);

  const {
    db,
    assignments: { reserve },
    observers,
    place,
  } = engine;

  // The calls each running finite query waits for.
  const reads = new Map<symbol, readonly string[]>();
  const awaited = () => new Set([...reads.values()].flat());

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

  const plan = yield* Effect.fromResult(PipelinePlan.make(pipeline, engine.resources));
  const work = Work.make(plan, place);
  const { clock, receipts, histories, order } = plan;

  for (const table of plan.tables) {
    yield* db.defineTable(table);
  }

  yield* db.defineView(plan.logicalCalls.source);

  for (const view of [
    ...order.flatMap(({ view, levels }) => [view, ...levels.flat().map((uses) => uses.view)]),
    ...(histories.size ? work.definitions : []),
  ]) {
    yield* db.defineView(view);
  }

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

    const [stop] = yield* db.rows(work.stopped(ids));
    return stop && stops.get(stop.id);
  });

  const save = Effect.fnUntraced(function* (call: LogicalCall.Request) {
    const tx = yield* Transaction;
    return yield* tx.put(historyOf(call.functionId).request, call);
  });

  const decide = Effect.fnUntraced(function* (id: string, decision: LogicalCall.Decision) {
    const tx = yield* Transaction;
    return yield* tx.put(historyOf(id).decision, decision);
  });

  // Creates calls and deliveries in one transaction, numbered in the order it needs them.
  const creating = Effect.fnUntraced(function* (position?: number) {
    const tx = yield* Transaction;
    const last = (yield* tx.get(clock, "")) ?? { position: 0, nextSequence: 0 };
    let { nextSequence } = last;

    // Even an empty insert can produce a first result, such as count() = 0.
    // Advance the input before reading the changes that outboxes will deliver.
    if (position !== undefined) {
      yield* tx.put(clock, { position, nextSequence });
    }

    const readyAt = yield* Clock.currentTimeMillis;
    const span = yield* Effect.option(Effect.currentSpan);

    const trace = Option.getOrUndefined(
      Option.map(span, ({ traceId, spanId, sampled }) => ({ traceId, spanId, sampled })),
    );

    const fresh = (
      call: Pick<LogicalCall.Request, "functionId" | "memoKey" | "input" | "since">,
      logicalCallId: string,
    ): LogicalCall.Request => ({
      ...call,
      logicalCallId,
      sequence: nextSequence++,
      readyAt,
      trace,
    });

    return {
      need: Effect.fnUntraced(function* (
        { functionId, key, input }: PipelinePlan.Use,
        since: number | undefined,
      ) {
        const existing = yield* tx.get(historyOf(functionId).request, key);

        const next = LogicalCall.demand(existing, since, () =>
          fresh({ functionId, memoKey: key, input, since }, SecureRandom.uuidV4Unsafe()),
        );

        return next === existing ? next : yield* save(next);
      }),
      deliver: Effect.fnUntraced(function* (outbox: string, changes: readonly unknown[]) {
        const deliveryId = SecureRandom.uuidV4Unsafe();
        const input = { deliveryId, changes };
        const call = { functionId: outbox, memoKey: deliveryId, input, since: undefined };
        yield* save(fresh(call, deliveryId));
      }),
      finish: Effect.suspend(() =>
        nextSequence === last.nextSequence
          ? Effect.void
          : Effect.asVoid(tx.put(clock, { position: position ?? last.position, nextSequence })),
      ),
    };
  });

  type Creating = Effect.Success<ReturnType<typeof creating>>;

  // Creates the children that a suspended call requested and links them to it.
  const bind = Effect.fnUntraced(function* (
    parent: LogicalCall.LogicalCall,
    physicalCallId: string,
    reply: typeof Suspended.Type,
    need: Creating["need"],
  ) {
    const tx = yield* Transaction;
    const { logicalCallId, functionId, since } = parent;
    const children: string[] = [];

    for (const { functionId, input } of yield* Replay.requested(reply, plan.functions)) {
      const [found] = yield* tx.rows(plan.memoKey(functionId, input));
      const child = yield* need({ functionId, key: found!.key, input }, since);
      children.push(child.logicalCallId);
    }

    const cycle = yield* tx.rows(work.cycle(logicalCallId, children));

    if (cycle.length) {
      return yield* error(`Cyclic call to ${functionId}`);
    }

    const [previous] = yield* tx.rows(Work.requested(plan.dependencies, logicalCallId));

    for (const edge of Replay.bind(
      logicalCallId,
      physicalCallId,
      reply,
      children,
      previous!.requests,
    )) {
      yield* tx.put(plan.dependencies, edge);
    }
  });

  // An indeterminate child settles its parents, and theirs in turn. A stopped child
  // leaves them suspended, so they can continue after a reopen.
  const abandon = Effect.gen(function* () {
    const tx = yield* Transaction;
    const parents = yield* tx.rows(work.abandoned);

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
    const tx = yield* Transaction;

    // Registration orders each query after the calls whose history it reads.
    for (const { view, levels, outbox } of order) {
      for (const uses of levels.flat()) {
        for (const use of yield* tx.rows(Work.uncalled(uses, plan))) {
          yield* need({ functionId: uses.functionId, ...use }, since);
        }
      }

      // Also refuses an answer that leaves a view impossible to compute.
      const rows = yield* tx.rows(view);

      if (outbox !== undefined) {
        const differences = Work.undelivered(historyOf(outbox), plan, view.query, rows);
        const found = yield* tx.rows(differences, "copies");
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
    calls?: readonly LogicalCall.LogicalCall[];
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
  const request = Effect.fnUntraced(function* (uses: readonly PipelinePlan.Use[]) {
    const create = yield* creating();

    const calls = yield* Effect.forEach(uses, (use) => create.need(use, undefined), {
      concurrency: 1,
    });

    yield* publish(create, undefined);
    yield* create.finish;
    return calls.map(({ logicalCallId }) => logicalCallId);
  });

  const commit = <A>(step: Effect.Effect<A, Failure, Transaction>) =>
    db.transaction(step).pipe(dataErrors);

  // The calls without a final outcome that these uses of a finite query need, and
  // whether it created any of them.
  const waitFor = Effect.fnUntraced(function* (level: readonly PipelinePlan.Uses[]) {
    const needs: string[] = [];
    const missing: PipelinePlan.Use[] = [];

    for (const uses of level) {
      const { functionId } = uses;
      const pending = Work.pending(uses, historyOf(functionId), plan.lookups.get(functionId)!);

      for (const { id, key, input } of yield* db.rows(pending)) {
        if (id === null) {
          missing.push({ functionId, key, input });
        } else {
          needs.push(id);
        }
      }
    }

    if (missing.length) {
      const ids = yield* commit(request(missing));
      needs.push(...ids);
    }

    return { needs, created: missing.length > 0 };
  });

  // Records a physical call, if there is one, with what the engine decides about its members.
  const move = Effect.fnUntraced(function* (
    id: string,
    ids: readonly string[],
    {
      physical,
      next = () => undefined,
      answered,
    }: {
      physical?: PhysicalCall.PhysicalCall;
      next?: (call: LogicalCall.LogicalCall, index: number) => LogicalCall.Decision | undefined;
      answered?: Answered;
    },
  ) {
    const tx = yield* Transaction;
    const found = yield* tx.rows(Work.members(historyOf(id), ids), "index");
    const calls = found.map(({ call }) => call);
    const decisions = calls.map(next).filter(Predicate.isNotUndefined);

    if (physical) {
      yield* tx.put(historyOf(id).physical, physical);
    }

    yield* Effect.forEach(decisions, (decision) => decide(id, decision), { concurrency: 1 });
    return yield* advance({ calls, lost: decisions.some(isLost), ...(answered && { answered }) });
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

        const physical = PhysicalCall.finish(running, known, at);

        if (PhysicalCall.Outcome.$is("Replied")(known) && known.usage) {
          const tx = yield* Transaction;

          for (const [sequence, { resource, amount }] of known.usage.entries()) {
            yield* tx.put(plan.usage.get(resource)!, {
              functionId: id,
              physicalCallId,
              sequence,
              amount,
            });
          }
        }

        if (PhysicalCall.Outcome.$is("Rejected")(known)) {
          const next = (call: LogicalCall.LogicalCall) => LogicalCall.stop(call, known.error);
          return yield* move(id, membersOf(running), { physical, next });
        }

        const replyAt = (index: number) => PhysicalCall.replyAt(known, index);

        return yield* move(id, membersOf(running), {
          physical,
          next: (call, index) => LogicalCall.settle(call, replyAt(index), retry(id), at),
          answered: { physicalCallId, replyAt },
        });
      }),
    ).pipe(
      PhysicalCall.Outcome.$is("Rejected")(outcome)
        ? holding(membersOf(running), outcome.error)
        : Function.identity,
    );

  const isRunning = (call: PhysicalCall.PhysicalCall): call is PhysicalCall.Running =>
    call.status === "running";

  const canStart = Effect.fnUntraced(function* (attempts: readonly PhysicalCall.Attempt[]) {
    const found = yield* db.rows(Work.still(work, awaited(), attempts));
    return found.length === attempts.length;
  }, EngineError.refail);

  const attempt = Effect.fnUntraced(function* (row: Work.Ready) {
    const history = historyOf(row.functionId);
    const input = yield* history.decodeInput(row.input);
    const { logicalCallId, attempt, readyAt, trace } = row;
    const next = { logicalCallId, input, attempt, readyAt, trace };

    // A queued call has requested nothing yet, and a delivery never can.
    if (row.status === "Queued" || history.outbox) {
      return next;
    }

    const recorded = work.results(row.logicalCallId);
    const answers = yield* db.rows(recorded, "sequence");
    const results = yield* Replay.results(answers);
    return results.length ? { ...next, results } : next;
  }, EngineError.refail);

  const awaitThrough = Effect.fnUntraced(
    function* (position: number) {
      if (!histories.size) {
        return Option.some(undefined);
      }

      const needed = awaited();
      const found = [...(yield* db.rows(work.accepted(needed, position)))];

      if (found.length && !stops.size) {
        return Option.none();
      }

      // An input waits for whatever it would ask for alone, even when a later one
      // asked first.
      for (const { levels } of order) {
        for (const { view } of levels.flat()) {
          const uses = plan.through(view, position);

          const shared = yield* db.rows(work.shared(needed, uses)).pipe(
            // The pipeline may never have been in this state, so it can't fail there.
            Effect.catchTag("ViewError", () => Effect.succeed([])),
          );

          found.push(...shared);
        }
      }

      const failure = yield* stoppedBy(found.map(({ id }) => id));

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

    const { position } = (yield* db.get(clock, "")) ?? { position: 0 };
    const { steps, result } = plan.finite(query, position);

    const read = Symbol();

    const step = Effect.gen(function* () {
      reads.delete(read);

      for (const { pin, levels } of steps) {
        yield* pin(db);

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

      return yield* Effect.asSome(db.rows(result));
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
        const tx = yield* Transaction;
        const target = plan.inboxes.get(inbox);

        if (!target) {
          return yield* error(`Unknown inbox: ${inbox}`);
        }

        yield* Effect.try({ try: () => encode(rows), catch: error });
        const { position } = (yield* tx.get(clock, "")) ?? { position: 0 };
        const receipt = { id: SecureRandom.uuidV4Unsafe(), since: position + 1 };
        let latest: PipelinePlan.Receipt | undefined;
        let index = 0;

        for (const { key, value } of rows) {
          if (key !== undefined) {
            const accepted = yield* tx.get(receipts, encode([inbox, key]));

            if (accepted) {
              if (!latest || accepted.since > latest.since) {
                latest = accepted;
              }

              continue;
            }

            yield* tx.put(receipts, { inbox, key, ...receipt });
          }

          yield* tx.put(target.table, target.row(receipt.since, index++, value));
        }

        // A replay can span several commits. Waiting through the latest covers
        // every requested record without picking up unrelated later work.
        if (index === 0 && latest) {
          return { receipt: latest, created: false };
        }

        yield* advance({ position: receipt.since });
        return { receipt, created: true };
      }),
    ).pipe(EngineError.refail);

  const recover = commit(
    Effect.gen(function* () {
      const tx = yield* Transaction;
      const now = yield* Clock.currentTimeMillis;
      const calls: LogicalCall.LogicalCall[] = [];
      let lost = false;

      for (const functionId of plan.functions.keys()) {
        const resources = engine.resources.get(functionId) ?? [];

        if (resources.length) {
          yield* tx.put(plan.catalog, {
            functionId,
            resources: resources.map(({ name, usage }) => ({
              name,
              fields: PipelinePlan.numericFields(usage.schema.fields.amount),
            })),
          });
        }
      }

      // Applies the current retry policy, which can replace an earlier decision.
      const again = Effect.fnUntraced(function* (
        call: LogicalCall.LogicalCall,
        last: PhysicalCall.Ended | undefined,
      ) {
        const { functionId: id, logicalCallId } = call;
        const next = last && LogicalCall.settle(call, last.reply, retry(id), now);
        yield* next ? decide(id, next) : tx.delete(plan.decisions, logicalCallId);
        lost ||= next !== undefined && isLost(next);
        calls.push(call);
      });

      const decided = yield* tx.rows(Work.recoverable(plan, work));
      const interrupted: PhysicalCall.Running[] = [];

      for (const call of yield* tx.rows(Work.interrupted(plan, work, leases))) {
        const { functionId: id } = call;
        const running: PhysicalCall.Running = { ...call, status: "running" };
        const found = yield* tx.rows(Work.members(historyOf(id), membersOf(running)), "index");
        yield* tx.put(plan.physicalCalls, { ...call, status: "indeterminate" });

        for (const member of found) {
          yield* again(member.call, { reply: undefined });
        }

        interrupted.push(running);
      }

      for (const { call, status, result } of decided) {
        const history = historyOf(call.functionId);
        const input = yield* history.decodeInput(call.input);

        yield* again(
          { ...call, input },
          status === null || result === null
            ? undefined
            : {
                reply: PhysicalCall.replyOf(
                  { status },
                  { result: yield* history.decodeResult(result) },
                ),
              },
        );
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

  const find = Effect.fnUntraced(function* (physicalCallId: string) {
    const call = yield* db.get(plan.physicalCalls, physicalCallId);
    return call && histories.has(call.functionId) && isRunning(call) ? call : undefined;
  }, EngineError.refail);

  const start = (physicalCall: PhysicalCall.Running, grant: Grant) =>
    commit(
      Effect.gen(function* () {
        yield* reserve(grant);
        return yield* move(physicalCall.functionId, membersOf(physicalCall), {
          physical: physicalCall,
        });
      }),
    ).pipe(Effect.andThen(report(physicalCall)), Effect.andThen(follow), EngineError.refail);

  const stop = (id: string, ids: readonly string[], error: EngineError) =>
    commit(move(id, ids, { next: (call) => LogicalCall.stop(call, error) })).pipe(
      holding(ids, error),
      Effect.andThen(follow),
      EngineError.refail,
    );

  const settle = (...[running, outcome, at, completion]: Parameters<typeof finish>) =>
    finish(running, outcome, at, completion).pipe(
      Effect.as(outcome),
      Effect.catchTag("EngineError", (error) =>
        Effect.gen(function* () {
          const rejected = PhysicalCall.Outcome.Rejected({ error });
          yield* finish(running, rejected, at, completion);
          return rejected;
        }),
      ),
      Effect.flatMap((committed) => {
        if (PhysicalCall.Outcome.$is("Replied")(committed)) {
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
      ? db.rows(installed.view).pipe(EngineError.refail)
      : Effect.fail(error(`Unknown view: ${id}`));
  };

  const subscribe = (id: string) => {
    const installed = plan.views.get(id);
    return installed
      ? db.subscribe(installed.view).pipe(Stream.mapError(error))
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
    work,
    awaited,
    canStart,
    attempt,
    find,
    start,
    stop,
    settle,
    operations,
  };
});
