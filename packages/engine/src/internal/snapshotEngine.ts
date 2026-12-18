import { Requirements } from "@tractorbeam/sdk/Fn";
import { project } from "@tractorbeam/sdk/internal/procedure";
import { encode } from "@tractorbeam/sdk/internal/value";
import type * as Pipeline from "@tractorbeam/sdk/Pipeline";
import * as PipelineEngine from "@tractorbeam/sdk/PipelineEngine";
import { Change, type Fields, Plan, type Query } from "@tractorbeam/sdk/Query";
import * as Worker from "@tractorbeam/sdk/Worker";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
  ): Layer.Layer<
    Id,
    E | PipelineEngine.EngineError,
    R | Layer.Services<P["functions" | "outboxes"][number]["Live"]>
  >;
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

      const register: PipelineEngine.PipelineEngine["Service"]["register"] = (pipeline) =>
        Effect.gen(function* () {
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
          const pendingViews = new Set(pipeline.views);
          const known = new Set(pipeline.inboxes.map((i) => i.id));
          const queries: Array<{ id: string; query: Query<Fields> }> = [];

          while (pendingViews.size) {
            const view = [...pendingViews].find((v) => inputs(v.query).isSubsetOf(known));

            if (!view) {
              return yield* Effect.fail(error("Missing input or cyclic view dependency"));
            }

            queries.push(view);
            known.add(view.id);
            pendingViews.delete(view);
          }

          for (const outbox of pipeline.outboxes) {
            for (const source of inputs(outbox.query)) {
              if (!known.has(source)) {
                return yield* Effect.fail(error(`Missing input: ${source}`));
              }
            }

            queries.push(outbox);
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
                return yield* Effect.fail(error(`Unknown outbox: ${delivery.target}`));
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

              const result = results[0]!;

              if (Result.isFailure(result)) {
                return yield* Effect.fail(error(result.failure));
              }

              yield* db.commit(Effect.flatMap(Transaction, (tx) => tx.replace(queue, tail)));
            }
          });

          // A continuous pass owns the full set of live keys. A one-shot pass
          // can add memoized outcomes but cannot retire another consumer's key.
          const evaluation = Effect.gen(function* () {
            const outcomes = new Map<string, LocalDispatch.RecordedCall>();
            const recorded = yield* db.snapshot(name("outcomes"));

            for (const row of recorded.rows) {
              const outcome = row as LocalDispatch.RecordedCall;
              outcomes.set(outcome.key, outcome);
            }

            const live = new Set<string>();
            const added: LocalDispatch.RecordedCall[] = [];

            const resolve = Effect.fnUntraced(function* (
              query: Query<Fields>,
              sources: ReadonlyMap<string, readonly unknown[]>,
            ) {
              while (true) {
                const misses = new Map<string, { target: string; arg: unknown; retain: boolean }>();

                const rows = yield* Effect.try({
                  try: () =>
                    evaluate(
                      query,
                      sources,
                      (fn, arg) => {
                        const target = pipeline.functions.find((f) => f.id === fn);

                        if (!target) {
                          throw new Error(`Unknown function: ${fn}`);
                        }

                        const key = encode([fn, target.key ? project(arg, target.key) : arg]);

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

                        return outcome?.success ? outcome.value : pending;
                      },
                      () => misses.size > 0,
                    ),
                  catch: error,
                });

                if (!misses.size) {
                  return rows;
                }

                for (const record of yield* worker.execute(misses)) {
                  outcomes.set(record.key, record);

                  if (record.retain) {
                    added.push(record);
                  }
                }
              }
            });

            return {
              resolve,
              added,
              retained: () => [...outcomes.values()].filter((o) => o.retain || live.has(o.key)),
            };
          });

          const collect = Effect.fn("local.collect")(function* (query: Query<Fields>) {
            const sources = new Map<string, readonly unknown[]>();

            for (const source of inputs(query)) {
              if (!known.has(source)) {
                return yield* Effect.fail(error(`Unknown input: ${source}`));
              }

              const view = pipeline.views.find((v) => v.id === source);

              const input = yield* db.snapshot(
                view ? published(view.query) : name("input", source),
              );

              sources.set(source, input.rows);
            }

            const pass = yield* evaluation;
            const rows = yield* pass.resolve(query, sources);

            if (pass.added.length) {
              yield* db.commit(
                Effect.flatMap(Transaction, (tx) =>
                  Effect.forEach(pass.added, (record) => tx.insert(name("outcomes"), record), {
                    discard: true,
                    concurrency: 1,
                  }),
                ),
              );
            }

            return rows;
          });

          const append = Effect.fn("local.append")(function* (
            inbox: string,
            id: string,
            events: readonly unknown[],
          ) {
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
              return yield* Effect.fail(error(`Unknown inbox: ${inbox}`));
            }

            // Reject unsupported data before dispatching any external work.
            yield* Effect.try({ try: () => encode(events), catch: error });
            const next = [...previous, ...events];

            sources.set(inbox, next);

            const pass = yield* evaluation;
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

                yield* tx.replace(name("outcomes"), pass.retained());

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
          });

          const exclusive = <A, E extends { _tag: string }>(work: Effect.Effect<A, E>) =>
            work.pipe(
              lock.withPermits(1),
              Effect.mapError((e) =>
                Predicate.isTagged(e, "EngineError") && "cause" in e ? e : error(e),
              ),
            );

          return {
            append: (inbox, id, rows) =>
              inbox.schema
                .pipe(
                  Schema.toType,
                  Schema.Array,
                  Schema.decodeEffect,
                )(rows)
                .pipe(
                  Effect.mapError(error),
                  Effect.flatMap((valid) => exclusive(append(inbox.id, id, valid))),
                ),
            collect: (query) =>
              Effect.flatMap(
                exclusive(collect(query)),
                query[Plan].pipe(Schema.toType, Schema.Array, Schema.decodeUnknownEffect),
              ),
            snapshot: (q) =>
              installed.has(published(q))
                ? db.snapshot(published(q)).pipe(
                    Effect.mapError(error),
                    Effect.flatMap(
                      Schema.decodeUnknownEffect(
                        Schema.Struct({
                          frontier: Schema.String,
                          rows: q[Plan].pipe(Schema.toType, Schema.Array),
                        }),
                      ),
                    ),
                  )
                : Effect.fail(error("Query is not installed")),
            subscribe: (q, after) => {
              if (!installed.has(published(q))) {
                return Stream.fail(error("Query is not installed"));
              }

              const decode = Schema.decodeUnknownEffect(
                Schema.Struct({
                  frontier: Schema.String,
                  changes: q[Plan].pipe(Change, Schema.Array),
                }),
              );

              return db.subscribe(published(q), after).pipe(
                Stream.mapError((e) => (Predicate.isTagged(e, "InvalidFrontier") ? e : error(e))),
                Stream.mapEffect((frame) => decode(frame)),
              );
            },
          } satisfies Pipeline.Service;
        });

      return PipelineEngine.PipelineEngine.of({ register });
    }),
  );
}
