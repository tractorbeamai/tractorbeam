import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Dispatch from "./dispatch.ts";
import { difference, evaluate, inputs, pending, calledFunctions } from "./evaluate.ts";
import * as Execution from "./execution.ts";
import { type LogicalCall, Status } from "./execution.ts";
import * as Fn from "./fn.ts";
import * as Outbox from "./outbox.ts";
import type { Delivery } from "./outbox.ts";
import type * as Pipeline from "./pipeline.ts";
import * as PipelineEngine from "./pipelineEngine.ts";
import { Plan, type Fields, type Query } from "./query.ts";
import * as Replay from "./replay.ts";
import * as SqlStorage from "./sqlStorage.ts";
import { layerMemory as memory, Storage, type Table, Transaction } from "./storage.ts";
import { encode } from "./value.ts";
import * as Worker from "./worker.ts";
import { project } from "./workerProtocol.ts";

function earliest(calls: readonly LogicalCall[]) {
  let first: number | undefined;

  for (const { since } of calls) {
    if (since !== undefined && (first === undefined || since < first)) {
      first = since;
    }
  }

  return first;
}

// Unfinished work at one input position. Open counts its calls and deliveries
// and wakes waiters when the count reaches zero or an attempt fails. Abandoned
// is terminal: the work can never finish, so every receipt at or after the
// position fails with its cause.
type Outstanding = Data.TaggedEnum<{
  Open: {
    readonly count: number;
    readonly done: Deferred.Deferred<void, PipelineEngine.EngineError>;
  };
  Abandoned: { readonly cause: Cause.Cause<PipelineEngine.EngineError> };
}>;
const Outstanding = Data.taggedEnum<Outstanding>();
const isOpen = Outstanding.$is("Open");

const error = (cause: unknown) => PipelineEngine.EngineError.make({ cause });
const Receipt = Schema.Struct({ id: Schema.String, since: Schema.Int });

const planId = ({ [Plan]: { from, steps, select } }: Query<Fields>) =>
  encode([from, steps, select]);

export const layerMemory = withStorage(memory);
export const layerSql = withStorage(SqlStorage.layer);

function withStorage<E, R>(storage: Layer.Layer<Storage, E, R>) {
  function local<P extends Worker.Implemented, Id>(
    pipeline: P & {
      layer: Layer.Layer<Id, PipelineEngine.EngineError, PipelineEngine.PipelineEngine>;
    },
  ): Layer.Layer<Id, E | PipelineEngine.EngineError, R | Layer.Services<Worker.Dependencies<P>>>;
  function local<Err, Services>(
    worker: Worker.AnyWorker<Err, Services>,
  ): Layer.Layer<PipelineEngine.PipelineEngine, E | Err, R | Services>;

  function local<S extends Worker.Source, Id, Err, Services>(
    source: S & (Worker.AnyWorker<Err, Services> | { layer: Layer.Layer<Id, Err, Services> }),
  ) {
    const worker = Worker.from(source);

    const Engine = Layer.effect(
      PipelineEngine.PipelineEngine,
      Effect.flatMap(Dispatch.make(worker[Worker.Rpcs]), make),
    ).pipe(Layer.provide(worker[Worker.Handlers]), Layer.provide(storage));

    return Worker.Rpcs in source ? Engine : source.layer.pipe(Layer.provide(Engine));
  }

  return local;
}

/** @internal */
export const layerAssignments = (dispatch: ReturnType<typeof Dispatch.from>) =>
  Layer.effect(PipelineEngine.PipelineEngine, make(dispatch)).pipe(Layer.provide(memory));

const make = Effect.fnUntraced(function* (worker: ReturnType<typeof Dispatch.from>) {
  const db = yield* Storage;
  const scope = yield* Effect.scope;

  const register = Effect.fnUntraced(function* (pipeline: Pipeline.LogicalPlan) {
    for (const procedure of [...pipeline.functions, ...pipeline.outboxes]) {
      yield* worker.lookup(procedure.id);
    }

    // TODO: Check plan compatibility and migrate retained state on upgrades.
    // Deployment revisions must not reset receipts or pending deliveries.
    const name = (kind: string, id = "") => encode([pipeline.name, kind, id]);

    // Every relation the engine stores, with the schema storage encodes it
    // with. A function's calls and an outbox's deliveries get their own
    // tables so each table has one row type.
    const cursor: Table<number> = { id: name("cursor"), schema: Schema.Int };

    const receipt = (inbox: string, id: string): Table<typeof Receipt.Type> => ({
      id: name("receipt", encode([inbox, id])),
      schema: Receipt,
    });

    const published = (query: Query<Fields>): Table<unknown> => ({
      id: name("query", planId(query)),
      schema: Schema.toType(query.schema),
    });

    const received = new Map(
      pipeline.inboxes.map(({ id, schema }): [string, Table<unknown>] => [
        id,
        { id: name("input", id), schema: Schema.toType(schema) },
      ]),
    );

    const recorded = pipeline.functions.map((fn) => ({
      id: fn.id,
      logical: { id: name("history", fn.id), schema: Execution.LogicalCall(fn) },
      physical: { id: name("physicalCalls", fn.id), schema: Execution.PhysicalCall(fn) },
    }));

    const edges = { id: name("dependencies"), schema: Execution.Dependency };

    const undelivered = new Map(
      pipeline.outboxes.map(({ id, query }): [string, Table<Delivery>] => [
        id,
        { id: name("deliveries", id), schema: Outbox.Delivery(query) },
      ]),
    );

    // Plan once per registration, including views with no downstream consumer.
    const plans = [...pipeline.views, ...pipeline.outboxes];
    const results = new Map(plans.map(({ query }) => [query, published(query)]));

    const dependencies = new Map(plans.map((item) => [item.query, calledFunctions(item.query)]));

    const remaining = new Set(plans);

    const callTables = new Map<string, Fn.Logical>();

    for (const fn of pipeline.functions) {
      for (const table of [fn.logicalCalls, fn.physicalCalls, fn.dependencies]) {
        callTables.set(table.id, fn);
      }
    }

    const known = new Set(pipeline.inboxes.map((i) => i.id));
    const queries: Array<{ id: string; query: Query<Fields> }> = [];

    while (remaining.size) {
      const demanded = new Set([...remaining].flatMap((item) => dependencies.get(item.query)!));

      const ready = [...remaining.keys()].find((item) =>
        [...inputs(item.query)].every((id) => {
          const fn = callTables.get(id);
          return fn === undefined ? known.has(id) : !demanded.has(fn.id);
        }),
      );

      if (!ready) {
        return yield* error("Missing input or cyclic view/execution dependency");
      }

      queries.push(ready);

      if (pipeline.views.includes(ready)) {
        known.add(ready.id);
      }

      remaining.delete(ready);
    }

    // A view and an outbox can share stored rows. Only the view names a readable result.
    const views = new Map(pipeline.views.map(({ id, query }) => [id, results.get(query)!]));

    // Waiting for the permit is interruptible; publishing a commit and
    // registering the work it exposes must finish together.
    const writer = yield* Semaphore.make(1);

    const withWriterLock = <A, E>(work: Effect.Effect<A, E>) =>
      work.pipe(Effect.uninterruptible, writer.withPermits(1), PipelineEngine.EngineError.refail);

    // A receipt fences an input prefix. Descendants inherit the position of
    // the work that unlocked them, even when newer inputs have arrived.
    const stored = yield* db.snapshot(cursor).pipe(PipelineEngine.EngineError.refail);
    let position = stored.rows[0] ?? 0;

    // A call this process owns until it settles. It counts toward the
    // position it joined, which a private call gains only when a receipt
    // demands it, and is dispatched while a physical invocation is in flight.
    const calls = new Map<
      string,
      {
        since: number | undefined;
        dispatched: boolean;
        failure?: Cause.Cause<PipelineEngine.EngineError>;
        done: Deferred.Deferred<void, PipelineEngine.EngineError>;
      }
    >();

    const outstanding = new Map<number, Outstanding>();

    const track = (since: number | undefined) => {
      if (since === undefined) {
        return;
      }

      const work = outstanding.get(since);

      if (work === undefined) {
        outstanding.set(since, Outstanding.Open({ count: 1, done: Deferred.makeUnsafe() }));
      } else if (isOpen(work)) {
        outstanding.set(since, Outstanding.Open({ ...work, count: work.count + 1 }));
      }
    };

    const notifyFailure = (
      since: number | undefined,
      cause: Cause.Cause<PipelineEngine.EngineError>,
    ) => {
      if (since === undefined) {
        return;
      }

      const work = outstanding.get(since)!;

      if (isOpen(work)) {
        // A waiter can resend synchronously when we wake it.
        outstanding.set(since, Outstanding.Open({ ...work, done: Deferred.makeUnsafe() }));
        Deferred.doneUnsafe(work.done, Effect.failCause(cause));
      }
    };

    const finish = (since: number | undefined) => {
      if (since === undefined) {
        return;
      }

      const work = outstanding.get(since)!;

      if (!isOpen(work)) {
        return;
      }

      if (work.count > 1) {
        outstanding.set(since, Outstanding.Open({ ...work, count: work.count - 1 }));
      } else {
        outstanding.delete(since);
        Deferred.doneUnsafe(work.done, Effect.void);
      }
    };

    const abandon = (since: number | undefined, cause: Cause.Cause<PipelineEngine.EngineError>) => {
      if (since === undefined) {
        return;
      }

      const work = outstanding.get(since)!;

      if (isOpen(work)) {
        outstanding.set(since, Outstanding.Abandoned({ cause }));
        Deferred.doneUnsafe(work.done, Effect.failCause(cause));
      }
    };

    // A dispatch error stops these calls for this engine's lifetime only.
    function block(id: string, cause: Cause.Cause<PipelineEngine.EngineError>) {
      const owner = calls.get(id)!;
      owner.failure = cause;
      abandon(owner.since, cause);
      Deferred.doneUnsafe(owner.done, Effect.failCause(cause));
    }

    // The table owns delivery. A scoped FIFO per destination keeps an
    // unavailable sink from delaying inference or another destination.
    const queues = new Map<string, Queue.Queue<Delivery>>();

    const enqueue = (outbox: string, delivery: Delivery) => {
      track(delivery.since);
      return Queue.offer(queues.get(outbox)!, delivery);
    };

    for (const outbox of pipeline.outboxes) {
      const { queue, run } = yield* Outbox.make(
        outbox.id,
        undelivered.get(outbox.id)!,
        db,
        worker,
        withWriterLock,
        notifyFailure,
        finish,
        abandon,
      );

      queues.set(outbox.id, queue);
      yield* Effect.forkIn(run, scope);
    }

    const functions = new Map(pipeline.functions.map((f) => [f.id, f]));

    function memoKey(functionId: string, arg: unknown) {
      const fn = functions.get(functionId);

      if (!fn) {
        throw new Error(`Unknown function: ${functionId}`);
      }

      const operation = fn[Fn.Operation];

      if (fn.key === undefined && operation) {
        return encode([functionId, operation.name, operation.config, arg]);
      }

      return encode([functionId, fn.key && fn.key !== "input" ? project(arg, fn.key) : arg]);
    }

    let committed: Execution.History = {
      logical: new Map(),
      physical: new Map(),
      dependencies: new Map(),
    };

    const evaluation = Effect.fnUntraced(function* (
      continuous: boolean,
      since: number | undefined,
      updates: readonly LogicalCall[] = [],
      reports: readonly Dispatch.Update[] = [],
    ) {
      const history: Execution.History = {
        logical: new Map(committed.logical),
        physical: new Map(committed.physical),
        dependencies: new Map(committed.dependencies),
      };

      for (const call of updates) {
        history.logical.set(call.logicalCallId, call);
      }

      const byKey = new Map(Array.from(history.logical.values(), (call) => [call.memoKey, call]));
      const queued = new Map<string, LogicalCall>();

      const demand = (functionId: string, input: unknown) => {
        const key = memoKey(functionId, input);
        const previous = byKey.get(key);

        if (previous && Execution.settled(previous)) {
          return previous;
        }

        // A private call joins a receipt when an installed query demands it,
        // even if a suspended parent already depends on it.
        const call: LogicalCall = previous
          ? { ...previous, since: previous.since ?? since }
          : {
              functionId,
              input,
              memoKey: key,
              since,
              logicalCallId: SecureRandom.uuidV4Unsafe(),
              attempt: 0,
              status: Execution.queued,
            };

        byKey.set(key, call);
        history.logical.set(call.logicalCallId, call);
        queued.set(call.logicalCallId, call);
        return call;
      };

      const settled = updates.filter(Execution.settled);

      if (continuous) {
        for (const update of Execution.record(history, reports)) {
          yield* Replay.bind(
            history.logical.get(update.logicalCallId)!,
            update.report,
            functions,
            history,
            demand,
          );
        }

        // A restart or a dispatch error can end an invocation without a reply.
        for (const [id, physical] of history.physical) {
          if (
            physical.status === "running" &&
            physical.calls.every(
              (item) => !Status.guards.Running(history.logical.get(item.logicalCallId)!.status),
            )
          ) {
            history.physical.set(id, { ...physical, status: "indeterminate" });
          }
        }

        for (const call of history.logical.values()) {
          if (Status.guards.Suspended(call.status) || Status.guards.Queued(call.status)) {
            queued.set(call.logicalCallId, call);
          }
        }

        // An indeterminate child settles its parents. A dispatch error only
        // blocks them until restart, preserving their suspended attempts.
        let changed: boolean;

        do {
          changed = false;

          for (const call of queued.values()) {
            const indeterminate = history.dependencies
              .get(call.logicalCallId)
              ?.some(({ childLogicalCallId }) => {
                const cause = calls.get(childLogicalCallId)?.failure;

                if (cause && !calls.get(call.logicalCallId)?.failure) {
                  block(call.logicalCallId, cause);
                  changed = true;
                }

                return Status.guards.Indeterminate(history.logical.get(childLogicalCallId)!.status);
              });

            if (indeterminate) {
              const abandoned = Execution.transition(call, Execution.Event.Abandoned());
              history.logical.set(call.logicalCallId, abandoned);
              byKey.set(call.memoKey, abandoned);
              queued.delete(call.logicalCallId);
              settled.push(abandoned);
              changed = true;
            }
          }
        } while (changed);
      }

      const resolve = Effect.fnUntraced(function* (
        query: Query<Fields>,
        sources: Map<string, readonly unknown[]>,
      ) {
        for (const id of inputs(query)) {
          const fn = callTables.get(id);

          if (fn !== undefined && !sources.has(id)) {
            Execution.inspect(fn, history, sources);
          }
        }

        const lookup = (functionId: string, input: unknown) => {
          const { status } = demand(functionId, input);
          return Status.guards.Succeeded(status) ? status.value : pending;
        };

        return yield* Effect.try({
          try: () =>
            evaluate(query, sources, lookup, memoKey, () => !continuous && queued.size > 0),
          catch: error,
        });
      });

      return { resolve, queued, history, settled };
    });

    const submit = Effect.fn(`${pipeline.name}.submit`, { captureStackTrace: false })(function* (
      query: Query<Fields>,
    ) {
      // Freeze base rows, not partial view outputs. Rebuild only the
      // submitted query's ancestors for that fixed set of inputs.
      const sources = new Map<string, readonly unknown[]>();
      const needed = inputs(query);
      const ancestors: typeof queries = [];

      for (const item of queries.toReversed()) {
        if (pipeline.views.includes(item) && needed.has(item.id)) {
          ancestors.unshift(item);

          for (const source of inputs(item.query)) {
            needed.add(source);
          }
        }
      }

      for (const source of needed) {
        if (callTables.has(source)) {
          continue;
        }

        if (!known.has(source)) {
          return yield* error(`Unknown input: ${source}`);
        }

        const inbox = received.get(source);

        if (inbox) {
          const input = yield* db.snapshot(inbox);
          sources.set(source, input.rows);
        }
      }

      const steps = [...ancestors.map((item) => item.query), query];

      const evaluateStep = Effect.fnUntraced(function* (target: Query<Fields>) {
        const pass = yield* evaluation(false, undefined);
        const rows = yield* pass.resolve(target, sources);

        const fresh = [...pass.queued.values()].filter((call) => !calls.has(call.logicalCallId));

        if (fresh.length) {
          yield* publish(fresh, undefined);
        }

        return {
          rows,
          waiting: Array.from(pass.queued.keys(), (id) => calls.get(id)!.done),
        };
      });

      const run = Effect.gen(function* () {
        for (let index = 0; ;) {
          const evaluated = yield* withWriterLock(evaluateStep(steps[index]!));

          if (evaluated.waiting.length) {
            for (const done of evaluated.waiting) {
              yield* Deferred.await(done);
            }
          } else if (index === ancestors.length) {
            return evaluated.rows;
          } else {
            sources.set(ancestors[index++]!.id, evaluated.rows);
          }
        }
      });

      const fiber = yield* Effect.forkIn(run, scope);

      return { await: Fiber.join(fiber) };
    });

    function settle(batch: readonly LogicalCall[]) {
      for (const call of batch) {
        const owner = calls.get(call.logicalCallId);

        if (!owner) {
          continue;
        }

        calls.delete(call.logicalCallId);
        Deferred.doneUnsafe(owner.done, Effect.void);
        finish(owner.since);
      }
    }

    function publish(
      updates: readonly LogicalCall[],
      since: number | undefined,
      input?: {
        inbox: string;
        receipt: Table<typeof Receipt.Type>;
        events: readonly unknown[];
      },
      reports?: readonly Dispatch.Update[],
    ): Effect.Effect<string, PipelineEngine.EngineError> {
      return Effect.gen(function* () {
        const commit = SecureRandom.uuidV4Unsafe();
        const outgoing: [outbox: string, Delivery][] = [];
        const sources = new Map<string, readonly unknown[]>();

        for (const [source, table] of received) {
          const { rows } = yield* db.snapshot(table);
          sources.set(source, rows);
        }

        if (input) {
          const previous = sources.get(input.inbox);

          if (!previous) {
            return yield* error(`Unknown inbox: ${input.inbox}`);
          }

          yield* Effect.try({ try: () => encode(input.events), catch: error });
          sources.set(input.inbox, [...previous, ...input.events]);
        }

        const pass = yield* evaluation(true, since, updates, reports);
        const outputs = new Map<Table<unknown>, readonly unknown[]>();

        for (const item of queries) {
          const rows = yield* pass.resolve(item.query, sources);
          outputs.set(results.get(item.query)!, rows);

          if (pipeline.views.includes(item)) {
            sources.set(item.id, rows);
          }
        }

        yield* db.commit(
          Effect.gen(function* () {
            const tx = yield* Transaction;

            // An input always advances the position.
            if (input && since !== undefined) {
              yield* tx.replace(cursor, [since]);
              yield* tx.insert(input.receipt, { id: commit, since });
              yield* tx.replace(received.get(input.inbox)!, sources.get(input.inbox)!);
            }

            const logical = Map.groupBy(pass.history.logical.values(), (call) => call.functionId);
            const physical = Map.groupBy(pass.history.physical.values(), (call) => call.functionId);

            for (const table of recorded) {
              yield* tx.replace(table.logical, logical.get(table.id) ?? []);
              yield* tx.replace(table.physical, physical.get(table.id) ?? []);
            }

            yield* tx.replace(edges, [...pass.history.dependencies.values()].flat());

            for (const outbox of pipeline.outboxes) {
              const relation = results.get(outbox.query)!;
              const before = yield* tx.rows(relation);

              const changes = yield* Effect.try({
                try: () => difference(outputs.get(relation)!, before),
                catch: error,
              });

              if (changes.length) {
                const delivery: Delivery = {
                  deliveryId: encode([commit, outbox.id]),
                  logicalCallId: SecureRandom.uuidV4Unsafe(),
                  attempt: 0,
                  since,
                  changes,
                };

                outgoing.push([outbox.id, delivery]);
                yield* tx.insert(undelivered.get(outbox.id)!, delivery);
              }
            }

            for (const [relation, rows] of outputs) {
              yield* tx.replace(relation, rows);
            }
          }),
        );

        committed = pass.history;

        for (const [outbox, delivery] of outgoing) {
          yield* enqueue(outbox, delivery);
        }

        for (const call of updates) {
          const owner = calls.get(call.logicalCallId);

          if (owner && Status.guards.Suspended(call.status)) {
            owner.dispatched = false;
          }
        }

        yield* start([...pass.queued.values()]);
        settle(pass.settled);

        return commit;
      }).pipe(PipelineEngine.EngineError.refail);
    }

    // Register children before completing their parents. The writer is
    // the only place a call can acquire an owner, including on restart.
    const start = Effect.fnUntraced(function* (batch: readonly LogicalCall[]) {
      const history = committed;

      const fresh = batch.filter((call) => {
        let owner = calls.get(call.logicalCallId);

        if (!owner) {
          owner = { since: undefined, done: Deferred.makeUnsafe(), dispatched: false };
          calls.set(call.logicalCallId, owner);
        }

        // A call's position never changes once it has one.
        if (owner.since === undefined && call.since !== undefined) {
          owner.since = call.since;
          track(call.since);

          if (owner.failure) {
            abandon(call.since, owner.failure);
          }
        }

        if (
          owner.dispatched ||
          owner.failure ||
          (Status.guards.Suspended(call.status) && !Replay.ready(call, history))
        ) {
          return false;
        }

        owner.dispatched = true;
        return true;
      });

      for (const [id, group] of Map.groupBy(fresh, (c) => c.functionId)) {
        const rpc = yield* worker.lookup(id);

        const progress: Dispatch.Progress = (reports) =>
          withWriterLock(
            Effect.gen(function* () {
              const updates = reports.map((update) =>
                Execution.transition(committed.logical.get(update.logicalCallId)!, update),
              );

              yield* publish(updates, earliest(updates), undefined, reports);
            }),
          );

        yield* Effect.forEach(group, (call) => Replay.prepare(call, functions, history), {
          concurrency: 1,
        }).pipe(
          PipelineEngine.EngineError.refail,
          Effect.flatMap((batch) => worker.execute(rpc, batch, progress)),
          Effect.onErrorIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              withWriterLock(
                Effect.gen(function* () {
                  const unfinished: LogicalCall[] = [];

                  for (const { logicalCallId } of group) {
                    if (calls.has(logicalCallId)) {
                      block(logicalCallId, cause);
                      const call = committed.logical.get(logicalCallId)!;
                      unfinished.push(Execution.transition(call, Execution.Event.DispatchFailed()));
                    }
                  }

                  if (unfinished.length) {
                    yield* publish(unfinished, earliest(unfinished));
                  }
                }),
              ).pipe(Effect.orDie),
          ),
          Effect.forkIn(scope),
        );
      }
    });

    yield* withWriterLock(
      Effect.gen(function* () {
        const resume: LogicalCall[] = [];
        const dependencies = yield* db.snapshot(edges);
        committed.dependencies = Map.groupBy(dependencies.rows, (edge) => edge.parentLogicalCallId);

        for (const table of recorded) {
          const physical = yield* db.snapshot(table.physical);

          for (const call of physical.rows) {
            committed.physical.set(call.physicalCallId, call);
          }

          const { rows } = yield* db.snapshot(table.logical);

          for (const call of rows) {
            committed.logical.set(call.logicalCallId, call);

            if (!Execution.settled(call)) {
              const rpc = yield* worker.lookup(call.functionId);
              const { retry } = Context.get(rpc.annotations, Fn.Requirements);
              const resumed = Execution.Event.Resumed({ budget: retry?.maxAttempts ?? 1 });
              resume.push(Execution.transition(call, resumed));
            }
          }
        }

        for (const [outbox, table] of undelivered) {
          const { rows } = yield* db.snapshot(table);

          for (const delivery of rows) {
            yield* enqueue(outbox, delivery);
          }
        }

        if (resume.length) {
          yield* publish(resume, earliest(resume));
        }
      }),
    );

    const send = Effect.fnUntraced(function* (
      inbox: string,
      id: string,
      events: readonly unknown[],
    ) {
      const table = receipt(inbox, id);

      const {
        rows: [seen],
      } = yield* db.snapshot(table);

      let accepted = seen;

      if (!accepted) {
        const since = position + 1;
        const acceptedId = yield* publish([], since, { inbox, receipt: table, events });
        position = since;
        accepted = { id: acceptedId, since };
      }

      const waits = [...outstanding]
        .filter(([at]) => at <= accepted.since)
        .map(([, work]) =>
          Outstanding.$match(work, {
            Open: ({ done }) => Deferred.await(done),
            Abandoned: ({ cause }) => Effect.failCause(cause),
          }),
        );

      return {
        id: accepted.id,
        await: Effect.all(waits, { discard: true, concurrency: 1 }),
      };
    });

    return {
      send: (inbox, id, rows) => withWriterLock(send(inbox, id, rows)),
      submit: (query) => withWriterLock(submit(query)),
      snapshot: (id) => {
        const relation = views.get(id);
        return relation === undefined
          ? Effect.fail(error(`Unknown view: ${id}`))
          : db.snapshot(relation).pipe(PipelineEngine.EngineError.refail);
      },
      subscribe: (id, after) => {
        const relation = views.get(id);

        if (relation === undefined) {
          return Stream.fail(error(`Unknown view: ${id}`));
        }

        return db
          .subscribe(relation, after)
          .pipe(Stream.mapError((e) => (Predicate.isTagged(e, "InvalidCursor") ? e : error(e))));
      },
    } satisfies Pipeline.Encoded;
  });

  return PipelineEngine.makeUnsafe({ register });
});
