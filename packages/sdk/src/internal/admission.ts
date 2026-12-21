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
import type { Change, Writer } from "./engineWriter.ts";
import * as Execution from "./execution.ts";
import { Requirements } from "./fn.ts";
import * as Leases from "./leases.ts";
import { EngineError } from "./pipelineEngine.ts";
import { Resources } from "./procedure.ts";
import * as Resource from "./resource.ts";
import * as Scheduler from "./scheduler.ts";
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

export type Pipeline = {
  running: (id: string) => Execution.Running | undefined;
  eligible: (id: string, call: Execution.Attempt) => boolean;
  start: (physical: Execution.Running) => Effect.Effect<Change, EngineError>;
  settle: (
    physical: Execution.Running,
    outcome: Execution.Outcome,
    at: number,
  ) => Effect.Effect<Change, EngineError>;
  block: (ids: readonly string[], cause: Cause.Cause<EngineError>) => void;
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
  call: Execution.Attempt;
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

export const make = Effect.fnUntraced(function* <R extends Procedure, Id extends string>(
  writer: Writer,
  {
    [Rpcs]: group,
    [Resources]: resources,
  }: Pick<Worker<R, never, never, Id>, typeof Rpcs | typeof Resources>,
) {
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

  const { db, exclusive, stop } = writer;
  const pipelines = new Map<string, Pipeline>();
  const pending = new Map<number, Pending>();
  const leases = yield* Leases.make(db).pipe(EngineError.refail);
  const directIds = new Set<string>();

  const occupancy = () => new Set([...directIds, ...leases.active()]);
  let next = leases.nextGrant;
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

  const commit = Effect.fnUntraced(function* (...changes: readonly Change[]) {
    yield* writer.commit(...changes);
    wake();
  });

  const settleLeased = Effect.fnUntraced(function* (
    lease: Journal.Lease,
    outcome: Execution.Outcome,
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
    yield* commit(close, change);
  });

  const expire = Effect.fnUntraced(function* () {
    const now = yield* Clock.currentTimeMillis;

    for (const lease of leases.expired(now)) {
      yield* settleLeased(lease, Execution.Outcome.Unknown(), lease.expires);
    }

    return leases.nextExpiry();
  });

  for (const budget of budgets.values()) {
    const { rows } = yield* db.snapshot(budget.table).pipe(EngineError.refail);
    budget.history = [...rows];

    for (const row of rows) {
      next = Math.max(next, row.grant + 1);
    }
  }

  yield* exclusive(expire());

  yield* Effect.gen(function* () {
    while (true) {
      const revision = changed;
      const deadline = yield* exclusive(expire());
      yield* wait(revision, deadline);
    }
  }).pipe(
    Effect.onErrorIf((cause) => !Cause.hasInterruptsOnly(cause), stop),
    Effect.forkScoped,
  );

  const enqueueBatch = Effect.fn("Admission.enqueue", { captureStackTrace: false })(function* (
    pipeline: string,
    rpc: Procedure,
    calls: readonly Execution.Attempt[],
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
  }, exclusive);

  const enqueue = (pipeline: string, rpc: Procedure, calls: readonly Execution.Attempt[]) =>
    Effect.forEach(
      Map.groupBy(calls, (call) => call.delay),
      ([ms, batch]) => {
        const work = enqueueBatch(pipeline, rpc, batch);
        return ms > 0 ? Effect.delay(work, ms) : work;
      },
      { concurrency: Dispatch.concurrency, discard: true },
    );

  const authorize = Effect.fnUntraced(function* (
    items: Arr.NonEmptyReadonlyArray<Pending>,
    physicalCallId: string,
    at: number,
    grant: number,
    placement: Change,
  ) {
    const { pipeline, rpc, demands } = items[0];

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

    yield* commit(
      placement,
      {
        write: Effect.gen(function* () {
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

          for (const charge of charges) {
            charge.budget.history.push(...charge.rows);
          }
        }),
      },
      change,
    );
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
    function* <A>(
      prepare: (
        item: Pending,
        id: string,
        request: Effect.Success<ReturnType<typeof Dispatch.payload>>,
      ) => Effect.Effect<
        (grant: number, at: number) => { change: Change; value: A },
        Schema.SchemaError
      >,
    ) {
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
            const { pipeline, rpc } = items[0];
            const physicalCallId = SecureRandom.uuidV4Unsafe();

            const encoded = yield* Effect.result(
              Effect.gen(function* () {
                const request = yield* Dispatch.payload(
                  physicalCallId,
                  Arr.map(items, (item) => item.call),
                );

                return yield* prepare(items[0], physicalCallId, request);
              }),
            );

            const granted = yield* exclusive(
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

                const grant = next++;
                const { change, value } = encoded.success(grant, at);

                const result = yield* Effect.result(
                  authorize(items, physicalCallId, at, grant, change),
                );

                if (Result.isFailure(result)) {
                  block(items, result.failure);
                  return;
                }

                return value;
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

  const acquireLease = acquire(({ rpc, pipeline, parent }, id, request) =>
    Effect.map(
      Schema.encodeEffect(Schema.toCodecJson(rpc.payloadSchema))(request),
      (payload) => (grant, at) => {
        const { timeout } = Context.get(rpc.annotations, Requirements);

        const lease = leases.issue(
          pipeline,
          id,
          grant,
          at,
          Duration.toMillis(timeout ?? Duration.infinity),
        );

        return {
          change: lease,
          value: {
            token: lease.token,
            renewAfterMs: Leases.renewAfterMs,
            tag: rpc._tag,
            payload,
            ...(parent && { parent }),
          },
        };
      },
    ),
  );

  const layer = Control.toLayer({
    Acquire: () => acquireLease,
    Renew: Effect.fnUntraced(function* ({ token }) {
      const now = yield* Clock.currentTimeMillis;
      const renewal = leases.renew(token, now);

      if (!renewal) {
        return yield* StaleAssignment.make();
      }

      yield* writer.commit(renewal).pipe(Effect.orDie);
    }, exclusive),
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
          ? Execution.Outcome.Replied({ replies: reply.value })
          : Execution.Outcome.Rejected({
              cause: Cause.map(reply.cause, (cause) => EngineError.make({ cause })),
            });

        return yield* exclusive(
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

  const startDirect = acquire(({ pipeline, rpc }, physicalCallId, request) =>
    Effect.map(Schema.decodeEffect(rpc.payloadSchema)(request), (input) => () => ({
      change: {
        write: Effect.void,
        install: Effect.sync(() => {
          directIds.add(physicalCallId);
        }),
      },
      value: { registered: pipelines.get(pipeline)!, physicalCallId, rpc, input },
    })),
  ).pipe(selector.withPermits(1));

  const direct = (invoke: ReturnType<typeof Dispatch.make>) =>
    Effect.gen(function* () {
      while (true) {
        const { registered, physicalCallId, rpc, input } = yield* startDirect;

        const outcome = yield* invoke(rpc, input);

        yield* exclusive(
          Effect.gen(function* () {
            const physical = registered.running(physicalCallId)!;
            const now = yield* Clock.currentTimeMillis;
            const change = yield* registered.settle(physical, outcome, now);

            yield* commit(
              {
                write: Effect.void,
                install: Effect.sync(() => {
                  directIds.delete(physicalCallId);
                }),
              },
              change,
            );
          }),
        ).pipe(Effect.onErrorIf((cause) => !Cause.hasInterruptsOnly(cause), stop));
      }
    });

  function register(name: string, pipeline: Pipeline) {
    pipelines.set(name, pipeline);
    wake();
  }

  return { layer, lookup, register, leased: leases.outstanding, enqueue, direct };
});
