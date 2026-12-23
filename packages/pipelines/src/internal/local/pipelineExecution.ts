import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  type Database,
  type DatabaseError,
  Transaction,
  type ViewError,
} from "../database/database.ts";
import { EngineError } from "../engineError.ts";
import type { Suspended } from "../evaluation.ts";
import * as LogicalCall from "../execution/logicalCall.ts";
import * as PhysicalCall from "../execution/physicalCall.ts";
import * as Replay from "../execution/replay.ts";
import * as Work from "../execution/work.ts";
import * as Outbox from "../outbox.ts";
import { emit, type Observer } from "../pipelineReport.ts";
import { type Fields, inputs, type Query } from "../query.ts";
import type * as Pipeline from "../registration/pipeline.ts";
import * as PipelinePlan from "../registration/pipelinePlan.ts";
import type { Retry } from "../retry.ts";
import { encode } from "../value.ts";
import { type Assignments, close, type Grant, type Lease, leases } from "./assignments.ts";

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

/**
 * Runs one pipeline's transitions. Each operation is one transaction, which records
 * a fact with the calls, view versions and deliveries that follow from it.
 */
export const make = Effect.fnUntraced(function* (
  pipeline: Pipeline.LogicalPlan,
  db: Database["Service"],
  { reserve }: Pick<Assignments, "reserve">,
  observers: readonly Observer[],
  retry: (id: string) => Retry,
  // The pipeline's place among those of its engine.
  place: number,
) {
  const plan = yield* Effect.fromResult(PipelinePlan.make(pipeline));
  const work = Work.make(plan, place);
  const { clock, receipts, histories, order } = plan;

  yield* db.define(
    ...plan.tables,
    ...order.flatMap(({ view, levels }) => [view, ...levels.flat().map((uses) => uses.view)]),
    ...(histories.size ? work.definitions : []),
  );

  // Tells observers about a physical call that this pipeline started or finished.
  const report = (call: PhysicalCall.Running, outcome?: PhysicalCall.Outcome) =>
    emit(observers, pipeline.name, call, outcome);

  const historyOf = (id: string) => histories.get(id)!;
  const awaiting = (awaited: Iterable<string>) => Work.ids("awaited", awaited);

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

    const [stop] = yield* db.rows(work.stopped(Work.ids("waiting", ids)).source);
    return stop && stops.get(stop.id);
  });

  const save = Effect.fnUntraced(function* (call: LogicalCall.LogicalCall) {
    const tx = yield* Transaction;
    return yield* tx.put(historyOf(call.functionId).calls, call);
  });

  // Creates calls and deliveries in one transaction, numbered in the order it needs them.
  const creating = Effect.fnUntraced(function* (position?: number) {
    const tx = yield* Transaction;
    const last = (yield* tx.get(clock, "")) ?? { position: 0, sequence: 0 };
    let { sequence } = last;

    // Even an empty insert can produce a first result, such as count() = 0.
    // Advance the input before reading the changes that outboxes will deliver.
    if (position !== undefined) {
      yield* tx.put(clock, { position, sequence });
    }

    const readyAt = yield* Clock.currentTimeMillis;
    const span = yield* Effect.option(Effect.currentSpan);

    const trace = Option.getOrUndefined(
      Option.map(span, ({ traceId, spanId, sampled }) => ({ traceId, spanId, sampled })),
    );

    const fresh = (
      call: Pick<LogicalCall.LogicalCall, "functionId" | "memoKey" | "input" | "since">,
      logicalCallId: string,
    ): LogicalCall.LogicalCall => ({
      ...call,
      logicalCallId,
      sequence: sequence++,
      attempt: 0,
      status: LogicalCall.queued,
      readyAt,
      trace,
    });

    return {
      need: Effect.fnUntraced(function* (
        { functionId, key, input }: PipelinePlan.Use,
        since: number | undefined,
      ) {
        const existing = yield* tx.get(historyOf(functionId).calls, key);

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
        sequence === last.sequence
          ? Effect.void
          : Effect.asVoid(tx.put(clock, { position: position ?? last.position, sequence })),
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

    const requested = Work.ids("children", children);
    const cycle = yield* tx.rows(work.cycle(logicalCallId, requested).source);

    if (cycle.length) {
      return yield* error(`Cyclic call to ${functionId}`);
    }

    const edges = historyOf(functionId).dependencies!;

    const [previous] = yield* tx.rows(Work.requested(edges, logicalCallId).source);

    for (const edge of Replay.bind(
      logicalCallId,
      physicalCallId,
      reply,
      children,
      previous!.requests,
    )) {
      yield* tx.put(edges, edge);
    }
  });

  // An indeterminate child settles its parents, and theirs in turn. A stopped child
  // leaves them suspended, so they can continue after a reopen.
  const abandon = Effect.gen(function* () {
    const tx = yield* Transaction;
    const abandoned: LogicalCall.LogicalCall[] = [];

    for (;;) {
      const parents = yield* tx.rows(work.abandoned.source);

      if (!parents.length) {
        return abandoned;
      }

      for (const { functionId, memoKey } of parents) {
        const call = yield* tx.get(historyOf(functionId).calls, memoKey);
        const saved = yield* save(LogicalCall.abandon(call!));
        abandoned.push(saved);
      }
    }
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
        for (const change of yield* tx.changes(uses.view)) {
          if (Predicate.isTagged(change, "Insert")) {
            yield* need({ functionId: uses.functionId, ...change.row }, since);
          }
        }
      }

      if (outbox !== undefined) {
        const changes = yield* tx.changes(view);

        if (changes.length) {
          yield* deliver(outbox, changes);
        }
      }
    }
  });

  // Applies one transition with everything that follows from it: new calls
  // and deliveries.
  const advance = Effect.fnUntraced(function* ({
    updates = [],
    answered,
    position,
  }: {
    updates?: readonly LogicalCall.LogicalCall[];
    answered?: Answered | undefined;
    position?: number;
  }) {
    const create = yield* creating(position);
    const saved = yield* Effect.forEach(updates, save, { concurrency: 1 });

    let suspended = false;

    for (const [index, parent] of saved.entries()) {
      const reply = answered?.replyAt(index);

      if (answered && Predicate.isTagged(reply, "Suspended")) {
        yield* bind(parent, answered.physicalCallId, reply, create.need);
        suspended = true;
      }
    }

    // Only these can leave a parent waiting for a child with no known result.
    const lost = updates.some(({ status }) => Predicate.isTagged(status, "Indeterminate"));
    const abandoned = lost || suspended ? yield* abandon : [];
    const causes = [...updates, ...abandoned];

    // A worker can answer calls from several inputs together. Everything that
    // follows counts toward the earliest, so no wait ends before its work does.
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

      for (const { id, key, input } of yield* db.rows(pending.source)) {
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

  // Moves calls to their next status.
  const move = Effect.fnUntraced(function* (
    id: string,
    ids: readonly string[],
    step: (call: LogicalCall.LogicalCall, index: number) => LogicalCall.LogicalCall,
    answered?: Answered,
  ) {
    const tx = yield* Transaction;
    const found = yield* tx.rows(Work.members(historyOf(id), ids).source, "index");
    const updates = found.map(({ call, index }) => step(call, index));
    return yield* advance({ updates, answered });
  });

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
        const tx = yield* Transaction;
        const { functionId: id, physicalCallId } = running;
        const { outbox, physicalCalls } = historyOf(id);
        const known = outbox ? Outbox.diagnostic(outcome) : outcome;

        if (completion) {
          yield* close(completion.lease, completion.exit);
        }

        yield* tx.put(physicalCalls, PhysicalCall.finish(running, known, at));

        if (PhysicalCall.Outcome.$is("Rejected")(known)) {
          return yield* move(id, membersOf(running), (call) => LogicalCall.stop(call, known.error));
        }

        const replyAt = (index: number) => PhysicalCall.replyAt(known, index);

        return yield* move(
          id,
          membersOf(running),
          (call, index) => LogicalCall.settle(call, replyAt(index), retry(id), at),
          { physicalCallId, replyAt },
        );
      }),
    ).pipe(
      PhysicalCall.Outcome.$is("Rejected")(outcome)
        ? holding(membersOf(running), outcome.error)
        : Function.identity,
    );

  const isRunning = (call: PhysicalCall.PhysicalCall): call is PhysicalCall.Running =>
    call.status === "running";

  return {
    work,
    // Whether all of these attempts can still start. `awaited` names the calls that
    // running finite queries wait for.
    canStart: Effect.fnUntraced(function* (
      attempts: readonly PhysicalCall.Attempt[],
      awaited: Iterable<string>,
    ) {
      const found = yield* db.rows(Work.still(work, awaiting(awaited), attempts).source);
      return found.length === attempts.length;
    }, EngineError.refail),
    // The attempt that a row of the queue describes, with the results it replays.
    attempt: Effect.fnUntraced(function* (row: Work.Ready) {
      const history = historyOf(row.functionId);
      const decode = history.input.pipe(Schema.toType, Schema.toCodecJson, Schema.decodeEffect);
      const input = yield* decode(row.input);
      const next = LogicalCall.next({ ...row, input, status: { _tag: row.status } })!;

      // A queued call has requested nothing yet, and a delivery never can.
      if (row.status === "Queued" || !history.dependencies) {
        return next;
      }

      const recorded = work.results(history.dependencies, row.logicalCallId);
      const answers = yield* db.rows(recorded.source, "sequence");
      const results = yield* Replay.results(answers);
      return results.length ? { ...next, results } : next;
    }, EngineError.refail),
    // Whether the inputs through `position` still wait for calls, and the error that
    // will never let them finish, if there is one.
    unfinished: Effect.fnUntraced(function* (position: number, awaited: Iterable<string>) {
      if (!histories.size) {
        return { remains: false, failure: undefined };
      }

      const needed = awaiting(awaited);
      const found = [...(yield* db.rows(work.accepted(needed, position).source))];

      if (found.length && !stops.size) {
        return { remains: true, failure: undefined };
      }

      // An input waits for whatever it would ask for alone, even when a later one
      // asked first.
      for (const { levels } of order) {
        for (const { view } of levels.flat()) {
          const uses = plan.through(view, position);

          const shared = yield* db.rows(work.shared(needed, uses).source).pipe(
            // The pipeline may never have been in this state, so it can't fail there.
            Effect.catchTag("ViewError", () => Effect.succeed([])),
          );

          found.push(...shared);
        }
      }

      return { remains: found.length > 0, failure: yield* stoppedBy(found.map(({ id }) => id)) };
    }, EngineError.refail),
    // Starts reading a query over the inputs accepted so far. Each run of
    // `resume` goes as far as recorded answers allow. It returns the rows,
    // or the calls it needs first, whether it created any of them, and the error
    // that will never let them finish, if there is one.
    read: Effect.fnUntraced(function* (query: Query<Fields>) {
      const reason = PipelinePlan.invalid(plan, query);

      if (reason !== undefined) {
        return yield* error(reason);
      }

      const { position } = (yield* db.get(clock, "")) ?? { position: 0 };
      const { steps, result, sources } = plan.finite(query, position);

      // Copies each history when a step first reads it.
      const pin = Effect.fnUntraced(function* (names: Iterable<string>) {
        for (const name of names) {
          if (!sources.has(name)) {
            const stored = plan.sources.get(name) as Query<Fields>;
            const values = yield* db.query(stored);
            sources.set(name, { schema: Schema.toType(stored.schema), values });
          }
        }
      });

      const resume = Effect.gen(function* () {
        for (const { view, levels } of steps) {
          yield* pin(inputs(view.query));

          for (const level of levels) {
            const { needs, created } = yield* waitFor(level);

            if (needs.length) {
              return { rows: [], needs, created, failure: yield* stoppedBy(needs) };
            }
          }
        }

        return { rows: yield* db.rows(result), needs: [], created: false, failure: undefined };
      }).pipe(
        // A result that doesn't fit the query's schema is the caller's mistake, which
        // evaluations report apart from an engine failure.
        Effect.mapError((e) => {
          const cause = Predicate.isTagged(e, "ViewError") ? e.cause : e;
          return Schema.isSchemaError(cause) || Schema.is(EngineError)(cause)
            ? cause
            : error(cause);
        }),
      );

      return { resume };
    }, EngineError.refail),
    accept: (inbox: string, rows: readonly Pipeline.Input[]) =>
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
      ).pipe(EngineError.refail),
    // Settles what a restart interrupted: every running call without a lease.
    recover: commit(
      Effect.gen(function* () {
        const tx = yield* Transaction;
        const now = yield* Clock.currentTimeMillis;
        const interrupted: PhysicalCall.Running[] = [];
        const updates: LogicalCall.LogicalCall[] = [];

        for (const { id } of yield* tx.rows(work.active.source)) {
          const history = historyOf(id);

          for (const call of yield* tx.query(Work.interrupted(history, leases))) {
            yield* tx.put(history.physicalCalls, { ...call, status: "indeterminate" });
            interrupted.push({ ...call, status: "running" });
          }

          for (const { call, status, result } of yield* tx.query(Work.recoverable(history))) {
            const last =
              status === null || result === null
                ? undefined
                : { reply: PhysicalCall.replyOf({ status }, { result }) };

            updates.push(LogicalCall.recover(call, last, retry(history.id), now));
          }
        }

        if (updates.length) {
          yield* advance({ updates });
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
    ),
    // The physical call, if it still runs.
    find: Effect.fnUntraced(function* (physicalCallId: string) {
      for (const { physicalCalls } of histories.values()) {
        const call = yield* db.get(physicalCalls, physicalCallId);

        if (call) {
          return isRunning(call) ? call : undefined;
        }
      }

      return undefined;
    }, EngineError.refail),
    start: (physicalCall: PhysicalCall.Running, grant: Grant) =>
      commit(
        Effect.gen(function* () {
          yield* reserve(grant);
          const tx = yield* Transaction;
          const { functionId: id } = physicalCall;
          yield* tx.put(historyOf(id).physicalCalls, physicalCall);
          return yield* move(id, membersOf(physicalCall), LogicalCall.start);
        }),
      ).pipe(Effect.andThen(report(physicalCall)), EngineError.refail),
    // Records work that could not be dispatched as stopped.
    stop: (id: string, ids: readonly string[], error: EngineError) =>
      commit(move(id, ids, (call) => LogicalCall.stop(call, error))).pipe(
        holding(ids, error),
        EngineError.refail,
      ),
    // An answer can make a view fail, such as by an overflow. Stop the call then,
    // as for a malformed reply. An unavailable database says nothing about the answer.
    settle: (...[running, outcome, at, completion]: Parameters<typeof finish>) =>
      finish(running, outcome, at, completion).pipe(
        Effect.catchTag("EngineError", (error) =>
          finish(running, PhysicalCall.Outcome.Rejected({ error }), at, completion),
        ),
        Effect.andThen(report(running, outcome)),
        EngineError.refail,
      ),
    snapshot: (id: string) => {
      const installed = plan.views.get(id);
      return installed
        ? db.snapshot(installed.view).pipe(EngineError.refail)
        : Effect.fail(error(`Unknown view: ${id}`));
    },
    subscribe: (id: string, after: string) => {
      const installed = plan.views.get(id);
      return installed
        ? db
            .subscribe(installed.view, after)
            .pipe(Stream.mapError((e) => (Predicate.isTagged(e, "DatabaseError") ? error(e) : e)))
        : Stream.fail(error(`Unknown view: ${id}`));
    },
  };
});
