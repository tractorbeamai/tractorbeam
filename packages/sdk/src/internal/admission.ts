import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as Journal from "./assignmentStorage.ts";
import * as Dispatch from "./dispatch.ts";
import * as Execution from "./execution.ts";
import { Requirements } from "./fn.ts";
import * as Leases from "./leases.ts";
import { EngineError } from "./pipelineEngine.ts";
import { Resources } from "./procedure.ts";
import * as Resource from "./resource.ts";
import * as Scheduler from "./scheduler.ts";
import type { Storage } from "./storage.ts";
import { project } from "./value.ts";
import { Rpcs, type Worker } from "./worker.ts";
import {
  Control,
  exitCodec,
  InvalidCompletion,
  type Procedure,
  StaleAssignment,
} from "./workerProtocol.ts";

export { Control };

export type Change = { write: Journal.Write; install: Effect.Effect<void> };
export type Pipeline = {
  running: (id: string) => Execution.Running | undefined;
  eligible: (id: string, call: Dispatch.Call) => boolean;
  start: (physical: Execution.Running) => Effect.Effect<Change, EngineError>;
  settle: (
    physical: Execution.Running,
    outcome: Dispatch.Outcome,
    at: number,
  ) => Effect.Effect<Change, EngineError>;
  block: (ids: readonly string[], cause: Cause.Cause<EngineError>) => void;
  renewable?: () => boolean;
};

type Budget = {
  tables: Resource.Requirement<never>["tables"];
  table: ReturnType<typeof Journal.charges>;
  history: Journal.Charge[];
};

type Pending = {
  entry: Scheduler.Computation;
  pipeline: string;
  rpc: Procedure;
  call: Dispatch.Call;
  index: number;
  demands: ReadonlyMap<Budget, Resource.Demand>;
  parent: { traceId: string; spanId: string; sampled: boolean } | undefined;
};

// A selection sees a single revision, even when a custom selector suspends.
function snapshot(budgets: Iterable<Budget>, active: Set<string>, pending: readonly Pending[]) {
  const readers = new Map<Budget, ReturnType<typeof Resource.snapshot>>();

  for (const budget of budgets) {
    const admitted = budget.history.slice();

    const queued = pending
      .filter(({ demands }) => demands.has(budget))
      .map(({ demands, index }) => ({ demand: demands.get(budget)!.rows[index] }));

    const occupied = admitted.filter((row) => active.has(row.physicalCallId));
    readers.set(budget, Resource.snapshot(budget.tables, occupied, admitted, queued));
  }

  return (items: Arr.NonEmptyReadonlyArray<Pending>, now: number) =>
    Resource.combine(
      items[0].demands.entries().flatMap(([budget, { plans, rows }]) =>
        readers.get(budget)!(
          plans,
          items.map(({ index }) => ({ demand: rows[index] })),
          now,
        ),
      ),
      now,
    );
}

const recheckAt = (evaluation: Resource.Evaluation) =>
  evaluation.status === "waiting" ? (evaluation.recheckAt ?? Infinity) : Infinity;

export class Unschedulable extends Schema.TaggedError<Unschedulable>(
  "@tractorbeam/sdk/internal/assignments/Unschedulable",
)("Unschedulable", { tag: Schema.String, index: Schema.Int }) {}

export const make = Effect.fnUntraced(function* <R extends Procedure, Id extends string>({
  [Rpcs]: group,
  [Resources]: resources,
}: Pick<Worker<R, never, never, Id>, typeof Rpcs | typeof Resources>) {
  const scheduler = yield* Scheduler.Scheduler;

  const requirements = new Map<
    string,
    Map<Budget, Effect.Success<Resource.Requirement<never>["prepare"]>>
  >();

  const budgets = new Map<string, Budget>();

  for (const [tag, declarations] of resources) {
    const checks = new Map<Budget, Effect.Success<Resource.Requirement<never>["prepare"]>>();

    for (const { key, tables, prepare, schema } of declarations) {
      const check = yield* prepare;
      let budget = budgets.get(key);

      if (!budget) {
        budget = { tables, history: [], table: Journal.charges(key, schema) };
        budgets.set(key, budget);
      }

      if (checks.has(budget)) {
        return yield* Effect.die(`Duplicate resource requirement: ${key}`);
      }

      checks.set(budget, check);
    }

    requirements.set(tag, checks);
  }

  const lookup = (tag: string): Effect.Effect<Procedure> => {
    const rpc = group.requests.get(tag);
    return rpc
      ? Effect.succeed(rpc)
      : Effect.die(`Missing implementation for function or outbox: ${tag}`);
  };

  const writer = yield* Semaphore.make(1);

  const locked = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(Effect.uninterruptible, writer.withPermits(1));

  const pipelines = new Map<string, Pipeline>();
  const pending = new Map<number, Pending>();
  const leases = Leases.make();
  const directIds = new Set<string>();

  const occupancy = () =>
    new Set([...directIds, ...leases.open.values().map((l) => l.physicalCallId)]);

  const stopped = Deferred.makeUnsafe<never, EngineError>();

  const stop = (cause: Cause.Cause<EngineError>) =>
    Deferred.fail(stopped, EngineError.make({ cause }));

  let db: Storage["Service"];
  let next = 0;
  let changed = Deferred.makeUnsafe<void>();

  const wake = () => {
    const previous = changed;
    changed = Deferred.makeUnsafe();
    Deferred.doneUnsafe(previous, Effect.void);
  };

  const wait = Effect.fnUntraced(function* (revision: Deferred.Deferred<void>, deadline: number) {
    const delay = deadline - (yield* Clock.currentTimeMillis);

    if (delay > 0) {
      const signal = Deferred.await(revision);
      yield* Number.isFinite(delay) ? Effect.timeoutOption(signal, delay) : signal;
    }
  });

  const commit = Effect.fnUntraced(function* (change: Change, journal?: Change) {
    const write = journal ? Effect.andThen(journal.write, change.write) : change.write;
    yield* db.commit(write).pipe(EngineError.refail);

    if (journal) {
      yield* journal.install;
    }

    yield* change.install;
    wake();
  });

  const settleLeased = Effect.fnUntraced(function* (
    lease: Journal.Lease,
    outcome: Dispatch.Outcome,
    at: number,
    exit?: Schema.Json,
  ) {
    const pipeline = pipelines.get(lease.pipeline);
    const physical = pipeline?.running(lease.physicalCallId);
    const close = leases.close(lease, exit);

    if (!pipeline || !physical) {
      if (exit !== undefined) {
        return yield* Effect.die("Missing running call for a live report");
      }

      return yield* commit(close);
    }

    const change = yield* pipeline.settle(physical, outcome, at);
    yield* commit(change, close);
  });

  const expire = Effect.fnUntraced(function* () {
    const now = yield* Clock.currentTimeMillis;
    let deadline = Infinity;

    for (const lease of leases.open.values()) {
      if (lease.expires <= now) {
        yield* settleLeased(lease, Dispatch.Outcome.Unknown(), lease.expires);
      } else {
        deadline = Math.min(deadline, lease.expires);
      }
    }

    return deadline;
  });

  const open = Effect.fnUntraced(function* (storage: Storage["Service"]) {
    db = storage;
    const saved = yield* Journal.load(db);

    for (const lease of saved.leases) {
      leases.open.set(lease.token, lease);
      next = Math.max(next, lease.grant + 1);
    }

    for (const receipt of saved.receipts) {
      leases.receipts.set(receipt.token, receipt.exit);
    }

    for (const budget of budgets.values()) {
      const { rows } = yield* db.snapshot(budget.table);
      budget.history = [...rows];

      for (const row of rows) {
        next = Math.max(next, row.grant + 1);
      }
    }

    yield* locked(expire());

    yield* Effect.gen(function* () {
      while (true) {
        const revision = changed;
        const deadline = yield* locked(expire());
        yield* wait(revision, deadline);
      }
    }).pipe(
      Effect.onErrorIf((cause) => !Cause.hasInterruptsOnly(cause), stop),
      Effect.forkScoped,
    );
  }, EngineError.refail);

  const enqueue = Effect.fn("Admission.enqueue", { captureStackTrace: false })(function* (
    pipeline: string,
    rpc: Procedure,
    calls: readonly Dispatch.Call[],
  ) {
    const { batch } = Context.get(rpc.annotations, Requirements);
    const maxSize = batch?.maxSize ?? 1;

    if (!Number.isSafeInteger(maxSize) || maxSize < 1) {
      return yield* Effect.die("Invalid batch size");
    }

    const span = yield* Effect.option(Effect.currentSpan);

    const parent = Option.getOrUndefined(
      Option.map(span, ({ traceId, spanId, sampled }) => ({ traceId, spanId, sampled })),
    );

    const demands = new Map<Budget, Resource.Demand>();
    const inputs = calls.map((call) => call.input);

    for (const [budget, prepare] of requirements.get(rpc._tag)!) {
      const demand = yield* prepare(inputs);
      demands.set(budget, demand);
    }

    const now = yield* Clock.currentTimeMillis;
    const groupId = next;
    const check = snapshot(budgets.values(), occupancy(), [...pending.values()]);
    const ready: Pending[] = [];

    for (const [index, call] of calls.entries()) {
      const entry = {
        id: next++,
        maxSize,
        batchKey: [groupId, ...(batch?.key ? project(call.input, batch.key) : [])],
      };

      const item = { pipeline, rpc, call, entry, index, demands, parent };

      const evaluation = yield* Effect.try({
        try: () => check([item], now),
        catch: (cause) => EngineError.make({ cause }),
      });

      if (evaluation.status === "impossible") {
        return yield* Unschedulable.make({ tag: rpc._tag, index });
      }

      ready.push(item);
    }

    for (const item of ready) {
      pending.set(item.entry.id, item);
    }

    wake();
  });

  const authorize = Effect.fnUntraced(function* (
    items: Arr.NonEmptyReadonlyArray<Pending>,
    physicalCallId: string,
    at: number,
    direct: boolean,
  ) {
    const { pipeline, rpc, demands } = items[0];
    const grant = next++;
    const { timeout } = Context.get(rpc.annotations, Requirements);

    const lease = direct
      ? undefined
      : Leases.issue(
          pipeline,
          physicalCallId,
          grant,
          at,
          Duration.toMillis(timeout ?? Duration.infinity),
        );

    const charges = Array.from(demands, ([budget, { rows }]) => ({
      budget,
      rows: items.map(({ index }) => ({
        grant,
        at,
        pipeline,
        physicalCallId,
        demand: rows[index],
      })),
    }));

    const physical = Execution.running(
      rpc._tag,
      physicalCallId,
      at,
      Arr.map(items, (item) => item.call),
    );

    const change = yield* pipelines.get(pipeline)!.start(physical);

    yield* commit(change, {
      write: Effect.gen(function* () {
        if (lease) {
          yield* Journal.update([...leases.open.values(), lease]);
        }

        for (const charge of charges) {
          for (const row of charge.rows) {
            yield* charge.budget.table.insert(row);
          }
        }
      }),
      install: Effect.sync(() => {
        for (const { entry } of items) {
          pending.delete(entry.id);
        }

        if (lease) {
          leases.open.set(lease.token, lease);
        } else {
          directIds.add(physicalCallId);
        }

        for (const charge of charges) {
          charge.budget.history.push(...charge.rows);
        }
      }),
    });

    return lease;
  });

  function block(items: Arr.NonEmptyReadonlyArray<Pending>, cause: EngineError) {
    for (const { entry } of items) {
      pending.delete(entry.id);
    }

    pipelines.get(items[0].pipeline)!.block(
      items.map((item) => item.call.logicalCallId),
      Cause.fail(cause),
    );

    wake();
  }

  const acquire = Effect.fnUntraced(
    function* (direct: boolean) {
      while (true) {
        const now = yield* Clock.currentTimeMillis;
        let deadline = Infinity;
        const revision = changed;

        if (pending.size) {
          const jobs = new Map(pending);
          const entries = new Map(Array.from(jobs, ([id, item]) => [id, item.entry]));
          const check = snapshot(budgets.values(), occupancy(), [...jobs.values()]);

          const batch = (candidate: Scheduler.Candidate) => {
            Scheduler.validate(entries, candidate);
            return Arr.map(candidate.calls, (id) => jobs.get(id)!);
          };

          const selected = yield* scheduler.select({
            now,
            pending: [...entries.values()],
            evaluate: (candidate) => {
              const evaluation = check(batch(candidate), now);
              deadline = Math.min(deadline, recheckAt(evaluation));
              return evaluation;
            },
          });

          if (revision !== changed) {
            continue;
          }

          if (selected) {
            const items = batch(selected);
            const { pipeline, rpc, parent } = items[0];
            const physicalCallId = SecureRandom.uuidV4Unsafe();

            const encoded = yield* Effect.result(
              Effect.gen(function* () {
                const request = yield* Dispatch.payload(
                  physicalCallId,
                  Arr.map(items, (item) => item.call),
                );

                const input = direct
                  ? yield* Schema.decodeEffect(rpc.payloadSchema)(request)
                  : request;

                const payload = direct
                  ? null
                  : yield* Schema.encodeEffect(Schema.toCodecJson(rpc.payloadSchema))(input);

                return { input, payload };
              }),
            );

            const granted = yield* locked(
              Effect.gen(function* () {
                const at = yield* Clock.currentTimeMillis;

                if (
                  revision !== changed &&
                  (items[0].demands.size || items.some(({ entry }) => !pending.has(entry.id)))
                ) {
                  return;
                }

                const registered = pipelines.get(pipeline)!;
                const stale = items.filter(({ call }) => !registered.eligible(rpc._tag, call));

                if (stale.length) {
                  for (const { entry } of stale) {
                    pending.delete(entry.id);
                  }

                  wake();
                  return;
                }

                if (Result.isFailure(encoded)) {
                  block(items, EngineError.make({ cause: encoded.failure }));
                  return;
                }

                const evaluation = check(items, at);

                if (evaluation.status !== "ready") {
                  if (at !== now && check(items, now).status === "ready") {
                    return;
                  }

                  deadline = Math.min(deadline, recheckAt(evaluation));
                  return null;
                }

                const result = yield* Effect.result(authorize(items, physicalCallId, at, direct));

                if (Result.isFailure(result)) {
                  block(items, result.failure);
                  return;
                }

                return {
                  ...encoded.success,
                  rpc,
                  parent,
                  lease: result.success,
                  physicalCallId,
                  registered,
                };
              }),
            );

            if (granted) {
              return granted;
            }

            if (granted === undefined) {
              continue;
            }
          }
        }

        yield* wait(revision, deadline);
      }
    },
    Effect.onErrorIf((cause: Cause.Cause<never>) => !Cause.hasInterruptsOnly(cause), stop),
  );

  const layer = Control.toLayer({
    Acquire: () =>
      Effect.map(acquire(false), ({ lease, rpc, payload, parent }) => ({
        token: lease!.token,
        renewAfterMs: Leases.renewAfterMs,
        tag: rpc._tag,
        payload,
        ...(parent && { parent }),
      })),
    Renew: Effect.fnUntraced(function* ({ token }) {
      const now = yield* Clock.currentTimeMillis;
      const renewal = leases.renew(token, now);

      if (!renewal || pipelines.get(renewal.lease.pipeline)?.renewable?.() === false) {
        return yield* StaleAssignment.make();
      }

      yield* db.commit(renewal.write).pipe(Effect.orDie);
      yield* renewal.install;
    }, locked),
    Complete: Effect.fnUntraced(function* ({ token, exit }) {
      while (true) {
        const revision = changed;
        const receivedAt = yield* Clock.currentTimeMillis;
        const lease = yield* leases.report(token, exit, receivedAt);

        if (!lease) {
          return;
        }

        const physical = pipelines.get(lease.pipeline)?.running(lease.physicalCallId);

        if (!physical) {
          yield* wait(revision, lease.expires);
          continue;
        }

        const rpc = yield* lookup(physical.functionId);

        const reply = yield* Schema.decodeEffect(exitCodec(rpc))(exit).pipe(
          Effect.mapError((cause) => InvalidCompletion.make({ cause })),
        );

        if (Exit.isFailure(reply)) {
          if (reply.cause.reasons.length !== 1 || !Cause.isFailReason(reply.cause.reasons[0]!)) {
            return yield* InvalidCompletion.make();
          }
        } else if (reply.value.length !== physical.calls.length) {
          return yield* InvalidCompletion.make();
        }

        const outcome = Exit.isSuccess(reply)
          ? Dispatch.Outcome.Replied({ replies: reply.value })
          : Dispatch.Outcome.Rejected({
              cause: Cause.map(reply.cause, (cause) => EngineError.make({ cause })),
            });

        return yield* locked(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const current = yield* leases.report(token, exit, now);

            if (current) {
              yield* settleLeased(current, outcome, now, exit).pipe(Effect.orDie);
            }
          }),
        );
      }
    }),
  });

  const selector = yield* Semaphore.make(1);

  const direct = (invoke: ReturnType<typeof Dispatch.make>) =>
    Effect.gen(function* () {
      while (true) {
        const { registered, physicalCallId, rpc, input } = yield* acquire(true).pipe(
          selector.withPermits(1),
        );

        const outcome = yield* invoke(rpc, input);

        yield* locked(
          Effect.gen(function* () {
            const physical = registered.running(physicalCallId)!;
            const now = yield* Clock.currentTimeMillis;
            const change = yield* registered.settle(physical, outcome, now);

            yield* commit(change, {
              write: Effect.void,
              install: Effect.sync(() => {
                directIds.delete(physicalCallId);
              }),
            });
          }),
        ).pipe(Effect.onErrorIf((cause) => !Cause.hasInterruptsOnly(cause), stop));
      }
    });

  function register(name: string, pipeline: Pipeline) {
    pipelines.set(name, pipeline);
    wake();
  }

  function withdraw(name: string) {
    for (const [id, item] of pending) {
      if (item.pipeline === name) {
        pending.delete(id);
      }
    }

    wake();
  }

  const leased = (name: string, id: string) =>
    leases.open.values().some((l) => l.pipeline === name && l.physicalCallId === id);

  const dispatch = {
    lookup,
    open,
    locked,
    register,
    withdraw,
    leased,
    enqueue,
    direct,
    stopped: Deferred.await(stopped),
  };

  return { layer, dispatch };
});
export type Admission = Effect.Success<ReturnType<typeof make>>["dispatch"];
