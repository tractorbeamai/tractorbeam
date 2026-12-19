import * as Fn from "@tractorbeam/sdk/Fn";
import type * as Pipeline from "@tractorbeam/sdk/Pipeline";
import * as PipelineEngine from "@tractorbeam/sdk/PipelineEngine";
import type { Change, Fields, Query } from "@tractorbeam/sdk/Query";
import * as Worker from "@tractorbeam/sdk/Worker";
import { project } from "@tractorbeam/sdk/WorkerProtocol";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import type * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { Database, Transaction } from "./database.ts";
import { difference, evaluate, inputs, pending, targets as callTargets } from "./evaluate.ts";
import * as LocalDispatch from "./localDispatch.ts";
import * as Snapshots from "./snapshots.ts";
import { encode } from "./value.ts";

type Delivery = {
  target: string;
  deliveryId: string;
  changes: readonly Change<unknown>[];
  attempt?: number;
  logicalCallId?: string;
};
const error = (cause: unknown) => PipelineEngine.EngineError.make({ cause });
const planId = ({ from, steps, select }: Query<Fields>) => encode([from, steps, select]);

export function withStorage<E, R>(storage: Layer.Layer<Database, E, R>) {
  function local<P extends Worker.Implemented, Id>(
    pipeline: P & {
      layer: Layer.Layer<Id, PipelineEngine.EngineError, PipelineEngine.PipelineEngine>;
    },
  ): Layer.Layer<Id, E | PipelineEngine.EngineError, R | Layer.Services<Worker.Dependencies<P>>>;
  function local<RpcType extends Rpc.Any, Err, Services>(
    worker: Worker.Worker<RpcType, Err, Services>,
  ): Layer.Layer<PipelineEngine.PipelineEngine, E | Err, R | Services>;

  function local<S extends Worker.Source, Id, Err, Services>(
    source: S & { layer: Layer.Layer<Id, Err, Services> },
  ) {
    const Engine = layer(Worker.from(source)).pipe(Layer.provide(storage));
    return "rpcs" in source ? Engine : source.layer.pipe(Layer.provide(Engine));
  }

  return local;
}

export const layerMemory = withStorage(Snapshots.layerMemory);

// The writer publishes one transition at a time. Workers never hold its permit.
function layer<R extends Rpc.Any, E, Services>({
  rpcs,
  layer: handlers,
}: Worker.Worker<R, E, Services>) {
  return rpcs.pipe(LocalDispatch.make, layerWithDispatch, Layer.provide(handlers));
}

export function layerWithDispatch<R>(
  make: Effect.Effect<ReturnType<typeof LocalDispatch.from>, never, R>,
) {
  return Layer.effect(
    PipelineEngine.PipelineEngine,
    Effect.gen(function* () {
      const db = yield* Database;
      const scope = yield* Effect.scope;
      const lock = yield* Semaphore.make(1);
      const worker = yield* make;

      const register = Effect.fnUntraced(function* (pipeline: Pipeline.LogicalPlan) {
        const driver = yield* Semaphore.make(1);
        const durable = new Set<string>();

        for (const target of [...pipeline.functions, ...pipeline.outboxes]) {
          const rpc = yield* worker.lookup(target.id);

          if (Context.get(rpc.annotations, Fn.Requirements).execution === "durable") {
            durable.add(target.id);
          }
        }

        // TODO: Check plan compatibility and migrate retained state on upgrades.
        // Deployment revisions must not reset receipts or pending deliveries.
        const name = (kind: string, id = "") => encode([pipeline.name, kind, id]);
        const published = (query: Query<Fields>) => name("query", planId(query));
        // Plan once per registration, including views with no downstream consumer.
        const plans = [...pipeline.views, ...pipeline.outboxes];

        const dependencies = new Map(plans.map((item) => [item.query, callTargets(item.query)]));
        const remaining = new Set(plans);

        const tables = new Map<string, Fn.Logical>();

        for (const fn of pipeline.functions) {
          for (const table of [fn.logicalCalls, fn.physicalCalls, fn.attempts]) {
            tables.set(table.id, fn);
          }
        }

        const known = new Set(pipeline.inboxes.map((i) => i.id));
        const queries: Array<{ id: string; query: Query<Fields> }> = [];

        while (remaining.size) {
          const demanded = new Set([...remaining].flatMap((item) => dependencies.get(item.query)!));

          const ready = [...remaining.keys()].find((item) =>
            [...inputs(item.query)].every((id) => {
              const target = tables.get(id);
              return target === undefined ? known.has(id) : !demanded.has(target.id);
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
        const views = new Map(pipeline.views.map(({ id, query }) => [id, published(query)]));

        // A concurrent send can append deliveries while the destination runs.
        // Update only the head of the current queue, never a captured tail.
        const flush = Effect.gen(function* () {
          const queue = name("deliveries");
          const { rows } = yield* db.snapshot(queue);

          for (const row of rows) {
            const delivery = row as Delivery;

            const target = pipeline.outboxes.find((o) => `Outbox/${o.id}` === delivery.target);

            if (!target) {
              return yield* Effect.die(`Unknown outbox: ${delivery.target}`);
            }

            // Record dispatch before sending. A crash can lose the acknowledgement,
            // so a replay keeps the delivery ID but consumes another attempt.
            const attempt = (delivery.attempt ?? 0) + 1;
            const logicalCallId = delivery.logicalCallId ?? SecureRandom.uuidV4Unsafe();

            const replaceHead = (head: Delivery[]) =>
              db
                .commit(
                  Effect.gen(function* () {
                    const tx = yield* Transaction;
                    const current = yield* tx.rows(queue);
                    yield* tx.replace(queue, [...head, ...current.slice(1)]);
                  }),
                )
                .pipe(lock.withPermits(1));

            yield* replaceHead([{ ...delivery, logicalCallId, attempt }]);

            const rpc = yield* worker.lookup(target.id);

            const results = yield* worker.dispatch(
              rpc,
              [{ deliveryId: delivery.deliveryId, changes: delivery.changes }],
              [logicalCallId],
              attempt,
            );

            const result = results[0]!.result;

            if (!result) {
              return yield* error("Indeterminate outbox delivery");
            }

            if (Result.isFailure(result)) {
              return yield* error(result.failure);
            }

            yield* replaceHead([]);
          }
        });

        // A continuous pass owns the full set of live keys. A one-shot pass
        // can add memoized outcomes but cannot retire another consumer's key.
        const functions = new Map(pipeline.functions.map((f) => [f.id, f]));

        function memoKey(fn: string, arg: unknown) {
          const target = functions.get(fn);

          if (!target) {
            throw new Error(`Unknown function: ${fn}`);
          }

          return encode([fn, target.key ? project(arg, target.key) : arg]);
        }

        let temporary: LocalDispatch.RecordedCall[] = [];

        const evaluation = Effect.fnUntraced(function* (
          continuous: boolean,
          updates: readonly LocalDispatch.RecordedCall[] = [],
        ) {
          const outcomes = new Map<string, LocalDispatch.RecordedCall>();

          const records = yield* db.snapshot(name("history"));

          const history = new Map(
            (records.rows as readonly LocalDispatch.RecordedCall[]).map((call) => [
              call.logicalCallId,
              call,
            ]),
          );

          for (const call of [...temporary, ...updates]) {
            history.set(call.logicalCallId, call);
          }

          const retained = yield* db.snapshot(name("outcomes"));
          const active = new Set(retained.rows);

          // Finite and installed queries share the same pending logical calls.
          for (const call of updates) {
            active.add(call.logicalCallId);
          }

          for (const row of history.values()) {
            if (active.has(row.logicalCallId)) {
              outcomes.set(row.key, row);
            }
          }

          const live = new Map<string, LocalDispatch.Demand>();

          const eligible = (call: LocalDispatch.RecordedCall) =>
            outcomes.get(call.key)?.logicalCallId === call.logicalCallId &&
            (call.retain ||
              call.status !== undefined ||
              (continuous ? live.has(call.key) : active.has(call.logicalCallId)));

          const inspect = Effect.fnUntraced(function* (
            fn: Fn.Logical,
            sources: Map<string, readonly unknown[]>,
          ) {
            const logical = [];
            const physical = new Map<string, unknown>();
            const attempts = [];

            const decode = fn.error.pipe(
              Schema.toType,
              Schema.toCodecJson,
              Schema.decodeUnknownEffect,
            );

            for (const call of history.values()) {
              if (call.target !== fn.id || !durable.has(call.target)) {
                continue;
              }

              let outcome = Option.none<Result.Result<unknown, unknown>>();

              for (const [i, report] of call.attempts.entries()) {
                const { physicalCallId, result } = report;

                if (result && Result.isFailure(result)) {
                  const failure = yield* decode(result.failure);
                  outcome = Option.some(Result.fail(failure));
                } else {
                  outcome = Option.fromUndefinedOr(result);
                }

                attempts.push({
                  logicalCallId: call.logicalCallId,
                  physicalCallId,
                  attempt: i + 1,
                  result: outcome,
                });

                const settled = result ? "completed" : "indeterminate";

                physical.set(physicalCallId, {
                  physicalCallId,
                  status:
                    call.status === "running" && i === call.attempts.length - 1
                      ? "running"
                      : settled,
                  authorizedAt: DateTime.makeUnsafe(report.startedAt),
                  completedAt:
                    result && report.completedAt !== undefined
                      ? Option.some(DateTime.makeUnsafe(report.completedAt))
                      : Option.none(),
                });
              }

              logical.push({
                logicalCallId: call.logicalCallId,
                input: call.input,
                memoKey: call.key,
                isEligibleMemoTarget: eligible(call),
                outcome: call.status ? Option.none() : outcome,
                status:
                  call.status ??
                  Option.match(outcome, {
                    onNone: () => "indeterminate",
                    onSome: (result) => (Result.isSuccess(result) ? "succeeded" : "failed"),
                  }),
              });
            }

            sources.set(fn.logicalCalls.id, logical);
            sources.set(fn.physicalCalls.id, [...physical.values()]);
            sources.set(fn.attempts.id, attempts);
          });

          const queued: LocalDispatch.RecordedCall[] = [];

          const resolve = Effect.fnUntraced(function* (
            query: Query<Fields>,
            sources: Map<string, readonly unknown[]>,
          ) {
            for (const id of inputs(query)) {
              const fn = tables.get(id);

              if (fn !== undefined && !sources.has(id)) {
                yield* inspect(fn, sources);
              }
            }

            const lookup = (target: string, input: unknown) => {
              const key = memoKey(target, input);
              let call = outcomes.get(key);

              if (!live.has(key)) {
                const demand = { target, input, key };
                live.set(key, demand);

                if (!call) {
                  call = {
                    ...demand,
                    logicalCallId: SecureRandom.uuidV4Unsafe(),
                    attempts: [],
                    status: "queued",
                    retain: functions.get(target)!.memo && durable.has(target),
                  };

                  outcomes.set(key, call);
                  history.set(call.logicalCallId, call);
                }

                if (!continuous && call.status === "queued") {
                  queued.push(call);
                }
              }

              const result = call?.attempts.at(-1)?.result;
              return result && Result.isSuccess(result) ? result.success : pending;
            };

            return yield* Effect.try({
              try: () => evaluate(query, sources, lookup, memoKey, () => queued.length > 0),
              catch: error,
            });
          });

          return {
            resolve,
            queued,
            temporary: () =>
              [...outcomes.values()].filter((call) => !durable.has(call.target) && eligible(call)),
            complete: (calls: readonly LocalDispatch.RecordedCall[]) =>
              Effect.sync(() => {
                for (const call of calls) {
                  outcomes.set(call.key, call);
                  history.set(call.logicalCallId, call);
                }
              }),
            save: Effect.gen(function* () {
              const tx = yield* Transaction;

              yield* tx.replace(
                name("history"),
                [...history.values()].filter((call) => durable.has(call.target)),
              );

              yield* tx.replace(name("demand"), [...live.values()]);

              yield* tx.replace(
                name("outcomes"),
                [...outcomes.values()].filter(eligible).map((o) => o.logicalCallId),
              );
            }),
          };
        });

        const exclusive = <A, E>(work: Effect.Effect<A, E>) =>
          work.pipe(lock.withPermits(1), PipelineEngine.EngineError.refail);

        const submit = Effect.fn(`${pipeline.name}.submit`, { captureStackTrace: false })(
          function* (query: Query<Fields>) {
            // Freeze base rows, not partial view outputs. Rebuild only the
            // submitted query's ancestors at that finite input frontier.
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
              if (tables.has(source)) {
                continue;
              }

              if (!known.has(source)) {
                return yield* error(`Unknown input: ${source}`);
              }

              if (pipeline.inboxes.some((i) => i.id === source)) {
                const input = yield* db.snapshot(name("input", source));
                sources.set(source, input.rows);
              }
            }

            const targets = [...ancestors.map((item) => item.query), query];

            const passive = targets.every(
              (target) => !(dependencies.get(target) ?? callTargets(target)).length,
            );

            const run = Effect.gen(function* () {
              const pass = yield* exclusive(evaluation(false));

              let index = 0;
              let publishedCalls = false;

              while (true) {
                const rows = yield* pass.resolve(targets[index]!, sources);

                if (!pass.queued.length) {
                  if (index === ancestors.length) {
                    // History consumers may now have their own work. They
                    // must progress even if no further inbox batch arrives.
                    if (publishedCalls) {
                      yield* Effect.forkIn(drain, scope);
                    }

                    return rows;
                  }

                  sources.set(ancestors[index++]!.id, rows);
                  continue;
                }

                const batch = pass.queued.splice(0);

                yield* exclusive(publish(batch));
                publishedCalls = true;
                yield* execute(batch, pass.complete);
              }
            });

            const fiber = yield* (passive ? run : driver.withPermits(1)(run)).pipe(
              PipelineEngine.EngineError.refail,
              Effect.forkIn(scope),
            );

            return { await: Fiber.join(fiber) };
          },
        );

        const publish = Effect.fnUntraced(function* (
          updates: readonly LocalDispatch.RecordedCall[],
          input?: { inbox: string; receipt: string; events: readonly unknown[] },
        ) {
          const commit = SecureRandom.uuidV4Unsafe();
          const sources = new Map<string, readonly unknown[]>();

          for (const source of pipeline.inboxes) {
            const { rows } = yield* db.snapshot(name("input", source.id));
            sources.set(source.id, rows);
          }

          if (input) {
            const previous = sources.get(input.inbox);

            if (!previous) {
              return yield* error(`Unknown inbox: ${input.inbox}`);
            }

            yield* Effect.try({ try: () => encode(input.events), catch: error });
            sources.set(input.inbox, [...previous, ...input.events]);
          }

          const pass = yield* evaluation(true, updates);
          const outputs = new Map<string, readonly unknown[]>();

          for (const item of queries) {
            const rows = yield* pass.resolve(item.query, sources);
            outputs.set(published(item.query), rows);

            if (pipeline.views.includes(item)) {
              sources.set(item.id, rows);
            }
          }

          yield* db.commit(
            Effect.gen(function* () {
              const tx = yield* Transaction;

              if (input) {
                yield* tx.insert(input.receipt, commit);
                yield* tx.replace(name("input", input.inbox), sources.get(input.inbox)!);
              }

              yield* pass.save;

              for (const target of pipeline.outboxes) {
                const relation = published(target.query);
                const before = yield* tx.rows(relation);

                const changes = yield* Effect.try({
                  try: () => difference(outputs.get(relation)!, before),
                  catch: error,
                });

                if (changes.length) {
                  yield* tx.insert(name("deliveries"), {
                    target: `Outbox/${target.id}`,
                    deliveryId: encode([commit, target.id]),
                    changes,
                  });
                }
              }

              for (const [relation, rows] of outputs) {
                yield* tx.replace(relation, rows);
              }
            }),
          );

          temporary = pass.temporary();
          return commit;
        });

        // The committed demand relation is the source of work. A wakeup is
        // only a hint: a duplicate input can also resume an interrupted run.
        const work = Effect.gen(function* () {
          const demand = yield* db.snapshot(name("demand"));
          const active = yield* db.snapshot(name("outcomes"));
          const history = yield* db.snapshot(name("history"));
          const ids = new Set(active.rows);
          const keys = new Set((demand.rows as LocalDispatch.Demand[]).map((row) => row.key));
          return [...(history.rows as LocalDispatch.RecordedCall[]), ...temporary].filter(
            (call) => ids.has(call.logicalCallId) && keys.has(call.key) && call.status === "queued",
          );
        });

        // Only the sole driver can own an in-flight attempt. Once it exits,
        // preserve its last report: an unanswered RPC may have run remotely.
        const settleAbandoned = exclusive(
          Effect.gen(function* () {
            const history = yield* db.snapshot(name("history"));

            const abandoned = [...(history.rows as LocalDispatch.RecordedCall[]), ...temporary]
              .filter((call) => call.status === "running" || call.status === "retrying")
              .map((call) => ({ ...call, status: undefined }));

            if (abandoned.length) {
              yield* publish(abandoned);
            }
          }),
        );

        yield* settleAbandoned;

        const execute = (
          batch: readonly LocalDispatch.RecordedCall[],
          observe?: (calls: readonly LocalDispatch.RecordedCall[]) => Effect.Effect<void>,
        ) =>
          worker
            .execute(batch, (updates) =>
              exclusive(publish(updates)).pipe(
                Effect.flatMap(() => (observe ? observe(updates) : Effect.void)),
              ),
            )
            .pipe(Effect.tapError(() => settleAbandoned));

        const drain = Effect.gen(function* () {
          while (true) {
            const queued = yield* exclusive(work);

            if (!queued.length) {
              break;
            }

            yield* execute(queued);
          }

          yield* flush;
        }).pipe(driver.withPermits(1), PipelineEngine.EngineError.refail);

        const send = Effect.fnUntraced(function* (
          inbox: string,
          id: string,
          events: readonly unknown[],
        ) {
          const receipt = name("receipt", encode([inbox, id]));

          const {
            rows: [seen],
          } = yield* db.snapshot(receipt);

          const accepted =
            (seen as string | undefined) ?? (yield* publish([], { inbox, receipt, events }));

          const fiber = yield* Effect.forkIn(drain, scope);
          return { id: accepted, await: Fiber.join(fiber) };
        });

        return {
          send: (inbox, id, rows) => exclusive(send(inbox, id, rows)),
          submit: (query) => exclusive(submit(query)),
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
              .pipe(
                Stream.mapError((e) => (Predicate.isTagged(e, "InvalidFrontier") ? e : error(e))),
              );
          },
        } satisfies Pipeline.Encoded;
      });

      return PipelineEngine.makeEncoded({ register });
    }),
  );
}
