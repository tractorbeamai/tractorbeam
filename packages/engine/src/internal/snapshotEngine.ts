import * as Fn from "@tractorbeam/sdk/Fn";
import type * as Pipeline from "@tractorbeam/sdk/Pipeline";
import * as PipelineEngine from "@tractorbeam/sdk/PipelineEngine";
import type { Fields, Query } from "@tractorbeam/sdk/Query";
import * as Worker from "@tractorbeam/sdk/Worker";
import { project } from "@tractorbeam/sdk/WorkerProtocol";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import type * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { Database, type Table, Transaction } from "./database.ts";
import * as Dispatch from "./dispatch.ts";
import { difference, evaluate, inputs, pending, calledFunctions } from "./evaluate.ts";
import * as Execution from "./execution.ts";
import type { RecordedCall } from "./execution.ts";
import * as Outbox from "./outbox.ts";
import type { Delivery } from "./outbox.ts";
import * as Replay from "./replay.ts";
import * as Snapshots from "./snapshots.ts";
import { encode } from "./value.ts";

function earliest(calls: readonly RecordedCall[]) {
  let first: number | undefined;

  for (const { since } of calls) {
    if (since !== undefined && (first === undefined || since < first)) {
      first = since;
    }
  }

  return first;
}

const error = (cause: unknown) => PipelineEngine.EngineError.make({ cause });
const Receipt = Schema.Struct({ id: Schema.String, since: Schema.Int });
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
  return rpcs.pipe(Dispatch.make, layerWithDispatch, Layer.provide(handlers));
}

export function layerWithDispatch<R>(
  make: Effect.Effect<ReturnType<typeof Dispatch.from>, never, R>,
) {
  return Layer.effect(
    PipelineEngine.PipelineEngine,
    Effect.gen(function* () {
      const db = yield* Database;
      const scope = yield* Effect.scope;
      const worker = yield* make;

      const register = Effect.fnUntraced(function* (pipeline: Pipeline.LogicalPlan) {
        const durable = new Set<string>();

        for (const procedure of [...pipeline.functions, ...pipeline.outboxes]) {
          const rpc = yield* worker.lookup(procedure.id);

          if (Context.get(rpc.annotations, Fn.Requirements).execution === "durable") {
            durable.add(procedure.id);
          }
        }

        // TODO: Check plan compatibility and migrate retained state on upgrades.
        // Deployment revisions must not reset receipts or pending deliveries.
        const name = (kind: string, id = "") => encode([pipeline.name, kind, id]);

        // Every relation the engine stores, with the schema storage encodes it
        // with. A function's calls and an outbox's deliveries get their own
        // tables so each table has one row type. A durable function stores
        // all its calls; any other stores only the queued ones.
        const cursor: Table<number> = { id: name("cursor"), schema: Schema.Int };
        const eligibleCalls: Table<string> = { id: name("eligible"), schema: Schema.String };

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

        const recorded = new Map(
          pipeline.functions.map((fn): [string, Table<RecordedCall>] => [
            fn.id,
            {
              id: name(durable.has(fn.id) ? "history" : "demand", fn.id),
              schema: Execution.RecordedCall(fn),
            },
          ]),
        );

        const undelivered = new Map(
          pipeline.outboxes.map(({ id, query }): [string, Table<Delivery>] => [
            id,
            { id: name("deliveries", id), schema: Outbox.Delivery(query) },
          ]),
        );

        // Plan once per registration, including views with no downstream consumer.
        const plans = [...pipeline.views, ...pipeline.outboxes];
        const results = new Map(plans.map(({ query }) => [query, published(query)]));

        const dependencies = new Map(
          plans.map((item) => [item.query, calledFunctions(item.query)]),
        );

        const remaining = new Set(plans);

        const callTables = new Map<string, Fn.Logical>();

        for (const fn of pipeline.functions) {
          for (const table of [fn.logicalCalls, fn.physicalCalls, fn.attempts, fn.dependencies]) {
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
          work.pipe(
            Effect.uninterruptible,
            writer.withPermits(1),
            PipelineEngine.EngineError.refail,
          );

        // A receipt fences an input prefix. Descendants inherit the position of
        // the work that unlocked them, even when newer inputs have arrived.
        const stored = yield* db.snapshot(cursor).pipe(PipelineEngine.EngineError.refail);
        let position = stored.rows[0] ?? 0;

        const calls = new Map<
          string,
          {
            call: RecordedCall;
            dispatched: boolean;
            done: Deferred.Deferred<RecordedCall, PipelineEngine.EngineError>;
          }
        >();

        const outstanding = new Map<
          number,
          { count: number; done: Deferred.Deferred<void, PipelineEngine.EngineError> }
        >();

        const track = (since: number | undefined) => {
          if (since === undefined) {
            return;
          }

          const work = outstanding.get(since);

          if (work) {
            work.count++;
          } else {
            outstanding.set(since, { count: 1, done: Deferred.makeUnsafe() });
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

          // Abandoned work keeps its failure for every later waiter.
          if (Deferred.isDoneUnsafe(work.done)) {
            return;
          }

          // A waiter can resend synchronously when we wake it.
          const previous = work.done;
          work.done = Deferred.makeUnsafe();
          Deferred.doneUnsafe(previous, Effect.failCause(cause));
        };

        const finish = (since: number | undefined) => {
          if (since === undefined) {
            return;
          }

          const work = outstanding.get(since)!;

          if (--work.count === 0) {
            outstanding.delete(since);
            Deferred.doneUnsafe(work.done, Effect.void);
          }
        };

        // The work can never finish, so its position stays outstanding and
        // every receipt at or after it fails with this cause.
        const abandon = (
          since: number | undefined,
          cause: Cause.Cause<PipelineEngine.EngineError>,
        ) => {
          if (since !== undefined) {
            Deferred.doneUnsafe(outstanding.get(since)!.done, Effect.failCause(cause));
          }
        };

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

        // A continuous pass owns the full set of live keys. A one-shot pass
        // can add memoized outcomes but cannot retire another consumer's key.
        const functions = new Map(pipeline.functions.map((f) => [f.id, f]));

        function memoKey(functionId: string, arg: unknown) {
          const fn = functions.get(functionId);

          if (!fn) {
            throw new Error(`Unknown function: ${functionId}`);
          }

          if (fn.key === undefined && (!Predicate.isTagged(fn, "Fn") || fn.config)) {
            return encode([functionId, fn._tag, fn.config, arg]);
          }

          return encode([functionId, fn.key && fn.key !== "input" ? project(arg, fn.key) : arg]);
        }

        let temporary: RecordedCall[] = [];

        const evaluation = Effect.fnUntraced(function* (
          continuous: boolean,
          since: number | undefined,
          updates: readonly RecordedCall[] = [],
        ) {
          const outcomes = new Map<string, RecordedCall>();

          const history = new Map<string, RecordedCall>();

          for (const fn of pipeline.functions) {
            if (durable.has(fn.id)) {
              const { rows } = yield* db.snapshot(recorded.get(fn.id)!);

              for (const call of rows) {
                history.set(call.logicalCallId, call);
              }
            }
          }

          for (const call of [...temporary, ...updates]) {
            history.set(call.logicalCallId, call);
          }

          const retained = yield* db.snapshot(eligibleCalls);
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

          const live = new Set<string>();

          const eligible = (call: RecordedCall) =>
            outcomes.get(call.key)?.logicalCallId === call.logicalCallId &&
            (call.retain ||
              call.status !== "settled" ||
              (continuous ? live.has(call.key) : active.has(call.logicalCallId)));

          const queued: RecordedCall[] = [];

          // Calls are immutable. Store a transition's result wherever this pass
          // reads calls; queued entries are looked up again by id.
          const replace = (call: RecordedCall) => {
            history.set(call.logicalCallId, call);

            if (outcomes.get(call.key)?.logicalCallId === call.logicalCallId) {
              outcomes.set(call.key, call);
            }

            return call;
          };

          const demand = (functionId: string, input: unknown) => {
            const key = memoKey(functionId, input);
            let call = outcomes.get(key);

            if (!live.has(key)) {
              live.add(key);

              if (!call) {
                call = {
                  functionId,
                  input,
                  key,
                  since,
                  logicalCallId: SecureRandom.uuidV4Unsafe(),
                  attempts: [],
                  status: "queued",
                  retain: functions.get(functionId)!.memo && durable.has(functionId),
                };

                outcomes.set(key, call);
                history.set(call.logicalCallId, call);
              }

              if (call.status !== "settled") {
                // A private invocation joins a receipt only when an installed
                // query actually demands its value.
                if (continuous && call.since === undefined && since !== undefined) {
                  call = replace({ ...call, since });
                }

                queued.push(call);
              }
            }

            return call!;
          };

          const pinned = new Set<string>();
          const abandoned: RecordedCall[] = [];

          if (continuous) {
            for (const { logicalCallId } of updates) {
              const call = history.get(logicalCallId)!;

              if (call.status === "suspended") {
                const dependencies = yield* Replay.bind(call, functions, history, demand);

                if (dependencies) {
                  replace(Execution.transition(call, Execution.Event.Bound({ dependencies })));
                }
              }
            }

            for (const call of history.values()) {
              if (call.status === "settled" || !call.dependencies) {
                continue;
              }

              for (const edge of call.dependencies) {
                const child = history.get(edge.childLogicalCallId)!;
                pinned.add(child.logicalCallId);
                live.add(child.key);
              }

              if (call.status === "suspended" || call.status === "queued") {
                queued.push(call);
              }
            }

            // An indeterminate child has no typed answer to give its parent.
            let changed: boolean;

            do {
              changed = false;

              for (const { logicalCallId } of queued) {
                const call = history.get(logicalCallId)!;

                const indeterminate = call.dependencies?.some(({ childLogicalCallId }) => {
                  const child = history.get(childLogicalCallId)!;
                  return child.status === "settled" && !Execution.result(child);
                });

                if (call.status !== "settled" && indeterminate) {
                  abandoned.push(replace(Execution.transition(call, Execution.Event.Abandoned())));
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
                Execution.inspect(
                  fn,
                  durable.has(fn.id) ? history.values() : [],
                  eligible,
                  sources,
                );
              }
            }

            const lookup = (functionId: string, input: unknown) => {
              const call = demand(functionId, input);
              const result = Execution.result(call);
              return result && Result.isSuccess(result) ? result.success : pending;
            };

            return yield* Effect.try({
              try: () =>
                evaluate(query, sources, lookup, memoKey, () => !continuous && queued.length > 0),
              catch: error,
            });
          });

          return {
            resolve,
            queued,
            history,
            abandoned,
            temporary: () =>
              [...outcomes.values()].filter(
                (call) => !durable.has(call.functionId) && eligible(call),
              ),
            save: Effect.gen(function* () {
              const tx = yield* Transaction;

              for (const fn of pipeline.functions) {
                yield* tx.replace(
                  recorded.get(fn.id)!,
                  [...history.values()].filter(
                    (call) =>
                      call.functionId === fn.id &&
                      (durable.has(fn.id) ||
                        call.status !== "settled" ||
                        pinned.has(call.logicalCallId)),
                  ),
                );
              }

              yield* tx.replace(
                eligibleCalls,
                [...outcomes.values()].filter(eligible).map((o) => o.logicalCallId),
              );
            }),
          };
        });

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

            // Keep private answers across steps (including memo:false). Each
            // step joins already running calls before claiming any new ones.
            const answers: RecordedCall[] = [];

            const evaluateStep = Effect.fnUntraced(function* (step: Query<Fields>) {
              const pass = yield* evaluation(false, undefined, answers);
              const rows = yield* pass.resolve(step, sources);
              const fresh = pass.queued.filter((call) => !calls.has(call.logicalCallId));

              if (fresh.length) {
                yield* publish(fresh, undefined);
              }

              return {
                rows,
                waiting: pass.queued.map((call) => calls.get(call.logicalCallId)!.done),
              };
            });

            const run = Effect.gen(function* () {
              for (let index = 0; ;) {
                const evaluated = yield* withWriterLock(evaluateStep(steps[index]!));

                if (evaluated.waiting.length) {
                  for (const done of evaluated.waiting) {
                    const answer = yield* Deferred.await(done);
                    answers.push(answer);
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
          },
        );

        function publish(
          updates: readonly RecordedCall[],
          since: number | undefined,
          input?: {
            inbox: string;
            receipt: Table<typeof Receipt.Type>;
            events: readonly unknown[];
          },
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

            const pass = yield* evaluation(true, since, updates);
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

                yield* pass.save;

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
                      status: "pending",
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

            temporary = pass.temporary();

            for (const [outbox, delivery] of outgoing) {
              yield* enqueue(outbox, delivery);
            }

            for (const call of pass.abandoned) {
              const owner = calls.get(call.logicalCallId);

              if (!owner) {
                continue;
              }

              calls.delete(call.logicalCallId);
              Deferred.doneUnsafe(owner.done, Effect.succeed(call));
              finish(call.since);
            }

            // The committed version can carry more than the update, such as a
            // suspended parent's dependencies. Later transitions start from it.
            for (const { logicalCallId } of updates) {
              const owner = calls.get(logicalCallId);
              const call = pass.history.get(logicalCallId)!;

              if (owner && call.status !== "settled") {
                owner.call = call;

                if (call.status === "suspended") {
                  owner.dispatched = false;
                }
              }
            }

            yield* start(
              [...pass.queued, ...updates.filter((call) => call.status === "queued")],
              pass.history,
            );

            return commit;
          }).pipe(PipelineEngine.EngineError.refail);
        }

        // Register children before completing their parents. The writer is
        // the only place a call can acquire an owner, including on restart.
        const start = Effect.fnUntraced(function* (
          batch: readonly RecordedCall[],
          history: ReadonlyMap<string, RecordedCall>,
        ) {
          const latest = batch.map((call) => history.get(call.logicalCallId) ?? call);

          const fresh = latest.filter((call) => {
            if (call.status === "settled") {
              return false;
            }

            let owner = calls.get(call.logicalCallId);

            if (owner) {
              if (owner.call.since === undefined && call.since !== undefined) {
                track(call.since);
                owner.call = call;
              }
            } else {
              track(call.since);
              owner = { call, done: Deferred.makeUnsafe(), dispatched: false };
              calls.set(call.logicalCallId, owner);
            }

            if (owner.dispatched || (call.status === "suspended" && !Replay.ready(call, history))) {
              return false;
            }

            owner.dispatched = true;
            return true;
          });

          for (const [, group] of Map.groupBy(fresh, (c) =>
            encode([c.functionId, c.since, c.attempts.at(-1)?.attempt, c.status]),
          )) {
            const rpc = yield* worker.lookup(group[0]!.functionId);

            const report = (
              updates: readonly RecordedCall[],
              failure?: Cause.Cause<PipelineEngine.EngineError>,
            ) => {
              const commit = publish(updates, earliest(updates));

              const settle = Effect.sync(() => {
                for (const call of updates) {
                  const owner = calls.get(call.logicalCallId);

                  if (!owner) {
                    continue;
                  }

                  if (call.status === "settled") {
                    if (failure) {
                      notifyFailure(call.since, failure);
                    }

                    calls.delete(call.logicalCallId);

                    Deferred.doneUnsafe(
                      owner.done,
                      failure ? Effect.failCause(failure) : Effect.succeed(call),
                    );

                    finish(call.since);
                  }
                }
              });

              // Never expose an uncommitted answer. On dispatch failure wake
              // waiters even if recording the abandoned attempts also fails.
              return failure ? Effect.ensuring(commit, settle) : Effect.andThen(commit, settle);
            };

            const progress: Dispatch.Progress = (reports) =>
              withWriterLock(
                Effect.suspend(() =>
                  report(
                    reports.map((update) =>
                      Execution.transition(calls.get(update.logicalCallId)!.call, update),
                    ),
                  ),
                ),
              );

            yield* Effect.forEach(group, (call) => Replay.prepare(call, functions, history), {
              concurrency: 1,
            }).pipe(
              PipelineEngine.EngineError.refail,
              Effect.flatMap((batch) =>
                worker.execute(rpc, batch, group[0]!.attempts.at(-1), progress),
              ),
              Effect.onErrorIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) =>
                  withWriterLock(
                    Effect.gen(function* () {
                      const abandoned = group.flatMap(({ logicalCallId }) => {
                        const owner = calls.get(logicalCallId);
                        return owner
                          ? [Execution.transition(owner.call, Execution.Event.Abandoned())]
                          : [];
                      });

                      if (abandoned.length) {
                        yield* report(abandoned, cause);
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
            for (const [outbox, table] of undelivered) {
              const { rows } = yield* db.snapshot(table);

              for (const delivery of rows) {
                yield* enqueue(outbox, delivery);
              }
            }

            // A settled call outside durable history is a child that an
            // unfinished parent replays, so it comes back before its parents.
            const pinned: RecordedCall[] = [];
            const unfinished: RecordedCall[] = [];

            for (const table of recorded.values()) {
              const { rows } = yield* db.snapshot(table);

              for (const call of rows) {
                if (call.status !== "settled") {
                  const rpc = yield* worker.lookup(call.functionId);
                  const { retry } = Context.get(rpc.annotations, Fn.Requirements);
                  const resumed = Execution.Event.Resumed({ budget: retry?.maxAttempts ?? 1 });
                  unfinished.push(Execution.transition(call, resumed));
                } else if (!durable.has(call.functionId)) {
                  pinned.push(call);
                }
              }
            }

            const resume = [...pinned, ...unfinished];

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
            .map(([, work]) => Deferred.await(work.done));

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
              .pipe(
                Stream.mapError((e) => (Predicate.isTagged(e, "InvalidFrontier") ? e : error(e))),
              );
          },
        } satisfies Pipeline.Encoded;
      });

      return PipelineEngine.makeUnsafe({ register });
    }),
  );
}
