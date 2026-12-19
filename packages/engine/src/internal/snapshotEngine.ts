import { Requirements, type Plan as FunctionPlan } from "@tractorbeam/sdk/Fn";
import type * as Pipeline from "@tractorbeam/sdk/Pipeline";
import * as PipelineEngine from "@tractorbeam/sdk/PipelineEngine";
import type { Change, Fields, Query } from "@tractorbeam/sdk/Query";
import * as Worker from "@tractorbeam/sdk/Worker";
import { project } from "@tractorbeam/sdk/WorkerProtocol";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import type * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { Database, Transaction } from "./Database.ts";
import { difference, evaluate, inputs, pending } from "./evaluate.ts";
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

// A history reader runs after every query that demands its function. Walking
// the plan excludes symbol-keyed schemas and never treats memoKey as demand.
function calls(plan: unknown, found = new Set<string>()) {
  if (Array.isArray(plan)) {
    for (const child of plan) {
      calls(child, found);
    }
  } else if (Predicate.isObject(plan)) {
    if (typeof plan.call === "string") {
      found.add(plan.call);
    }

    for (const child of Object.values(plan)) {
      calls(child, found);
    }
  }

  return found;
}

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

// One local writer per pipeline. Resolve the DAG against a private
// snapshot, then publish all relations and delivery obligations in one commit.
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
      const lock = yield* Semaphore.make(1);
      const worker = yield* make;

      const register = Effect.fnUntraced(function* (pipeline: Pipeline.Plan) {
        const durable = new Set<string>();

        for (const target of [...pipeline.functions, ...pipeline.outboxes]) {
          const rpc = yield* worker.lookup(target.id);

          if (Context.get(rpc.annotations, Requirements).execution === "durable") {
            durable.add(target.id);
          }
        }

        // TODO: Check plan compatibility and migrate retained state on upgrades.
        // Deployment revisions must not reset receipts or pending deliveries.
        const name = (kind: string, id = "") => encode([pipeline.name, kind, id]);
        const published = (query: Query<Fields>) => name("query", planId(query));
        // Plan once per registration, including views with no downstream consumer.
        const plans = [...pipeline.views, ...pipeline.outboxes];
        const remaining = new Map(plans.map((item) => [item, calls(item.query)]));
        const tables = new Map<string, FunctionPlan>();

        for (const fn of pipeline.functions) {
          for (const table of [fn.logicalCalls, fn.physicalCalls, fn.attempts]) {
            tables.set(table.id, fn);
          }
        }

        const known = new Set(pipeline.inboxes.map((i) => i.id));
        const queries: Array<{ id: string; query: Query<Fields> }> = [];

        for (const item of [...pipeline.inboxes, ...pipeline.views]) {
          if (tables.has(item.id)) {
            return yield* error(`Reserved execution relation: ${item.id}`);
          }
        }

        while (remaining.size) {
          const demanded = new Set([...remaining.values()].flatMap((set) => [...set]));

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

        const installed = new Set(
          [
            ...pipeline.views,
            ...pipeline.outboxes.filter((o) => o.mode.kind === "materialize"),
          ].map((item) => published(item.query)),
        );

        // A failed delivery stays at the head. Reopening the same pipeline and
        // replaying the append retries it with exactly the original delivery ID.
        const flush = Effect.gen(function* () {
          const queue = name("deliveries");
          const { rows } = yield* db.snapshot(queue);

          for (const [index, row] of rows.entries()) {
            const delivery = row as Delivery;

            const target = pipeline.outboxes.find((o) => `Outbox/${o.id}` === delivery.target);

            if (!target) {
              return yield* Effect.die(`Unknown outbox: ${delivery.target}`);
            }

            // Record dispatch before sending. A crash can lose the acknowledgement,
            // so a replay keeps the delivery ID but consumes another attempt.
            const attempt = (delivery.attempt ?? 0) + 1;
            const logicalCallId = delivery.logicalCallId ?? SecureRandom.uuidV4Unsafe();
            const tail = rows.slice(index + 1);

            yield* db.commit(
              Effect.flatMap(Transaction, (tx) =>
                tx.replace(queue, [{ ...delivery, logicalCallId, attempt }, ...tail]),
              ),
            );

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

            yield* db.commit(Effect.flatMap(Transaction, (tx) => tx.replace(queue, tail)));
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

        const evaluation = Effect.fnUntraced(function* (continuous: boolean) {
          const outcomes = new Map<string, LocalDispatch.RecordedCall>();

          const records = yield* db.snapshot(name("history"));
          const history = records.rows as readonly LocalDispatch.RecordedCall[];
          const retained = yield* db.snapshot(name("outcomes"));
          const active = new Set(retained.rows);

          for (const row of history) {
            if (active.has(row.logicalCallId)) {
              outcomes.set(row.key, row);
            }
          }

          const live = new Set<string>();
          const added: LocalDispatch.RecordedCall[] = [];

          const eligible = (call: LocalDispatch.RecordedCall) =>
            outcomes.get(call.key)?.logicalCallId === call.logicalCallId &&
            (call.retain || (continuous ? live.has(call.key) : active.has(call.logicalCallId)));

          const inspect = Effect.fnUntraced(function* (
            declaration: FunctionPlan,
            sources: Map<string, readonly unknown[]>,
          ) {
            const fn = declaration.id;
            const logical = [];
            const physical = new Map<string, unknown>();
            const attempts = [];
            const rpc = yield* worker.lookup(fn);

            const decode = Schema.decodeUnknownEffect(
              Schema.toCodecJson(rpc.successSchema.value.failure),
            );

            for (const call of [...history, ...added]) {
              if (call.target !== fn) {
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

                physical.set(physicalCallId, {
                  physicalCallId,
                  status: result ? "completed" : "indeterminate",
                  authorizedAt: DateTime.makeUnsafe(report.startedAt),
                  completedAt: result
                    ? Option.some(DateTime.makeUnsafe(report.completedAt))
                    : Option.none(),
                });
              }

              logical.push({
                logicalCallId: call.logicalCallId,
                input: call.input,
                memoKey: call.key,
                isEligibleMemoTarget: eligible(call),
                outcome,
                status: Option.match(outcome, {
                  onNone: () => "indeterminate",
                  onSome: (result) => (Result.isSuccess(result) ? "succeeded" : "failed"),
                }),
              });
            }

            sources.set(declaration.logicalCalls.id, logical);
            sources.set(declaration.physicalCalls.id, [...physical.values()]);
            sources.set(declaration.attempts.id, attempts);
          });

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

            while (true) {
              const misses = new Map<string, { target: string; arg: unknown; retain: boolean }>();

              const rows = yield* Effect.try({
                try: () =>
                  evaluate(
                    query,
                    sources,
                    (fn, arg) => {
                      const key = memoKey(fn, arg);
                      const target = functions.get(fn)!;

                      if (durable.has(fn)) {
                        live.add(key);
                      }

                      const outcome = outcomes.get(key);

                      if (!outcome && !misses.has(key)) {
                        misses.set(key, {
                          target: fn,
                          arg,
                          retain: target.memo && durable.has(fn),
                        });
                      }

                      const result = outcome?.attempts.at(-1)?.result;
                      return result && Result.isSuccess(result) ? result.success : pending;
                    },
                    () => misses.size > 0,
                    memoKey,
                  ),
                catch: error,
              });

              if (!misses.size) {
                return rows;
              }

              for (const record of yield* worker.execute(misses)) {
                outcomes.set(record.key, record);

                added.push(record);
              }
            }
          });

          return {
            resolve,
            added,
            save: Effect.gen(function* () {
              const tx = yield* Transaction;

              if (added.length) {
                yield* tx.replace(name("history"), [...history, ...added]);
              }

              yield* tx.replace(
                name("outcomes"),
                [...outcomes.values()].filter(eligible).map((o) => o.logicalCallId),
              );
            }),
          };
        });

        const collect = Effect.fn(`${pipeline.name}.collect`, { captureStackTrace: false })(
          function* (query: Query<Fields>) {
            const sources = new Map<string, readonly unknown[]>();

            for (const source of inputs(query)) {
              if (tables.has(source)) {
                continue;
              }

              if (!known.has(source)) {
                return yield* error(`Unknown input: ${source}`);
              }

              const view = pipeline.views.find((v) => v.id === source);

              const input = yield* db.snapshot(
                view ? published(view.query) : name("input", source),
              );

              sources.set(source, input.rows);
            }

            const pass = yield* evaluation(false);
            const rows = yield* pass.resolve(query, sources);

            if (pass.added.length) {
              yield* db.commit(pass.save);
            }

            return rows;
          },
        );

        const append = Effect.fn(`${pipeline.name}.append`, { captureStackTrace: false })(
          function* (inbox: string, id: string, events: readonly unknown[]) {
            yield* flush;
            const receipt = name("receipt", encode([inbox, id]));

            const {
              rows: [seen],
            } = yield* db.snapshot(receipt);

            if (seen) {
              return seen as string;
            }

            const commit = SecureRandom.uuidV4Unsafe();
            const sources = new Map<string, readonly unknown[]>();

            for (const source of pipeline.inboxes) {
              const { rows } = yield* db.snapshot(name("input", source.id));
              sources.set(source.id, rows);
            }

            const previous = sources.get(inbox);

            if (!previous) {
              return yield* error(`Unknown inbox: ${inbox}`);
            }

            // Reject unsupported data before dispatching any external work.
            yield* Effect.try({ try: () => encode(events), catch: error });
            const next = [...previous, ...events];

            sources.set(inbox, next);

            const pass = yield* evaluation(true);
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
                yield* tx.insert(receipt, commit);
                yield* tx.replace(name("input", inbox), next);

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

            yield* flush;
            return commit;
          },
        );

        const exclusive = <A, E>(work: Effect.Effect<A, E>) =>
          work.pipe(lock.withPermits(1), PipelineEngine.EngineError.refail);

        return {
          append: (inbox, id, rows) => exclusive(append(inbox, id, rows)),
          collect: (query) => exclusive(collect(query)),
          snapshot: (q) =>
            installed.has(published(q))
              ? db.snapshot(published(q)).pipe(PipelineEngine.EngineError.refail)
              : Effect.fail(error("Query is not installed")),
          subscribe: (q, after) => {
            if (!installed.has(published(q))) {
              return Stream.fail(error("Query is not installed"));
            }

            return db
              .subscribe(published(q), after)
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
