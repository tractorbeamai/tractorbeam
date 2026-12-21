import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { Status as DeliveryStatus, Undeliverable } from "../Outbox.ts";
import * as Admission from "./admission.ts";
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
import type { Procedure } from "./workerProtocol.ts";

type History = Execution.History & { deliveries: Map<string, readonly Delivery[]> };

const error = (cause: unknown) => PipelineEngine.EngineError.make({ cause });
const Receipt = Schema.Struct({ id: Schema.String, since: Schema.Int });

const planId = ({ [Plan]: { from, steps, select } }: Query<Fields>) =>
  encode([from, steps, select]);

export const layerMemory = withStorage(memory);
export const layerSql = withStorage(SqlStorage.layer);

function withStorage<E, R>(storage: Layer.Layer<Storage, E, R>) {
  function local<P extends Worker.Implemented, Id, Err, Services>(
    pipeline: P & {
      layer: Layer.Layer<Id, PipelineEngine.EngineError, PipelineEngine.PipelineEngine>;
    },
    protocol: Layer.Layer<RpcClient.Protocol, Err, Services>,
  ): Layer.Layer<
    Id,
    E | PipelineEngine.EngineError | Err,
    R | Services | Worker.From<P>["resources"]
  >;
  function local<P extends Worker.Implemented, Id>(
    pipeline: P & {
      layer: Layer.Layer<Id, PipelineEngine.EngineError, PipelineEngine.PipelineEngine>;
    },
  ): Layer.Layer<Id, E | PipelineEngine.EngineError, R | Worker.LocalRequirements<P>>;
  function local<Err, Services, ResourceId extends string>(
    worker: Worker.AnyWorker<Err, Services, Procedure, ResourceId>,
  ): Layer.Layer<
    PipelineEngine.PipelineEngine,
    E | Err | PipelineEngine.EngineError,
    R | Services | ResourceId
  >;

  function local<S extends Worker.Source<Procedure>, Id, Err, Services>(
    source: S & (Worker.AnyWorker<Err, Services> | { layer: Layer.Layer<Id, Err, Services> }),
    protocol?: Layer.Layer<RpcClient.Protocol, Err, Services>,
  ) {
    const worker = Worker.from(source);
    const rpcs = worker[Worker.Rpcs];

    const client = protocol
      ? RpcClient.make(rpcs, { flatten: true })
      : RpcTest.makeClient(rpcs, { flatten: true });

    const Engine = Layer.effect(
      PipelineEngine.PipelineEngine,
      Effect.gen(function* () {
        const invoke = yield* client;
        const { dispatch } = yield* Admission.make(worker);
        const engine = yield* make(dispatch);
        const slot = dispatch.direct(Dispatch.make(invoke));

        yield* Effect.forEach(
          Effect.replicate(slot, Dispatch.concurrency),
          (run) => Effect.forkScoped(run),
          { concurrency: 1, discard: true },
        );

        return engine;
      }),
    ).pipe(Layer.provide([protocol ?? worker[Worker.Handlers], storage]));

    return Worker.Rpcs in source ? Engine : source.layer.pipe(Layer.provide(Engine));
  }

  return local;
}

/** @internal */
export const layerAssignments = <E = never, R = never>(
  dispatch: Admission.Admission,
  storage: Layer.Layer<Storage, E, R> = memory,
) => Layer.effect(PipelineEngine.PipelineEngine, make(dispatch)).pipe(Layer.provide(storage));

const make = Effect.fnUntraced(function* (worker: Admission.Admission) {
  const db = yield* Storage;
  yield* worker.open(db);
  const scope = yield* Effect.scope;

  const register = Effect.fnUntraced(function* (pipeline: Pipeline.LogicalPlan) {
    const procedures = new Map<string, Procedure>();

    for (const procedure of [...pipeline.functions, ...pipeline.outboxes]) {
      const rpc = yield* worker.lookup(procedure.id);
      procedures.set(procedure.id, rpc);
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

    const destinations = new Map(
      pipeline.outboxes.map((outbox) => [
        outbox.id,
        {
          ...outbox,
          rows: { id: name("deliveries", outbox.id), schema: Outbox.Delivery(outbox.query) },
          physical: {
            id: name("physicalCalls", outbox.id),
            schema: Execution.PhysicalCall({ output: Schema.Void, error: Schema.String }),
          },
        },
      ]),
    );

    const deliveryTables = new Map(
      pipeline.outboxes.flatMap((outbox) =>
        [outbox.deliveries, outbox.physicalCalls].map((table) => [table.id, outbox] as const),
      ),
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
      } else {
        const outbox = destinations.get(ready.id)!;
        known.add(outbox.deliveries.id);
        known.add(outbox.physicalCalls.id);
      }

      remaining.delete(ready);
    }

    // A view and an outbox can share stored rows. Only the view names a readable result.
    const views = new Map(pipeline.views.map(({ id, query }) => [id, results.get(query)!]));

    // Waiting for the permit is interruptible; publishing a commit and
    // registering the work it exposes must finish together.
    const withWriterLock = <A, E>(work: Effect.Effect<A, E>) =>
      work.pipe(worker.locked, PipelineEngine.EngineError.refail);

    // A receipt fences an input prefix. Descendants inherit the position of
    // the work that unlocked them, even when newer inputs have arrived.
    const stored = yield* db.snapshot(cursor).pipe(PipelineEngine.EngineError.refail);
    let position = stored.rows[0] ?? 0;

    // Includes backoff and payload preparation. Running calls live in history.
    const preparing = new Set<string>();
    const blocked = new Map<string, Cause.Cause<PipelineEngine.EngineError>>();
    let changed = Deferred.makeUnsafe<void>();

    function wake() {
      const previous = changed;
      changed = Deferred.makeUnsafe();
      Deferred.doneUnsafe(previous, Effect.void);
    }

    const functions = new Map(pipeline.functions.map((f) => [f.id, f]));

    function memoKey(functionId: string, arg: unknown) {
      const fn = functions.get(functionId);

      if (!fn) {
        throw new Error(`Unknown function: ${functionId}`);
      }

      return Fn.memoKey(fn, arg);
    }

    let committed: History = {
      logical: new Map(),
      physical: new Map(),
      dependencies: new Map(),
      deliveries: new Map(),
    };

    function copyHistory(source = committed): History {
      return {
        logical: new Map(source.logical),
        physical: new Map(source.physical),
        dependencies: new Map(source.dependencies),
        deliveries: new Map(source.deliveries),
      };
    }

    const evaluation = Effect.fnUntraced(function* (
      continuous: boolean,
      since: number | undefined,
      history: History = copyHistory(),
      updates: readonly LogicalCall[] = [],
      physical?: Execution.PhysicalCall,
    ) {
      for (const call of updates) {
        history.logical.set(call.logicalCallId, call);
      }

      const byKey = new Map(Array.from(history.logical.values(), (call) => [call.memoKey, call]));
      const queued = new Map<string, LogicalCall>();

      const demand = (functionId: string, input: unknown, existing?: Map<string, number>) => {
        const key = memoKey(functionId, input);
        const previous = byKey.get(key);

        if (previous && Execution.settled(previous)) {
          return previous;
        }

        // Only a new occurrence can move shared work to an earlier position.
        // Re-reading an unrelated pending row must not extend the earlier wait.
        const copies = existing?.get(key) ?? 0;

        if (copies) {
          existing!.set(key, copies - 1);
        }

        const at = previous?.since;

        const call: LogicalCall = previous
          ? {
              ...previous,
              since:
                !copies && since !== undefined && (at === undefined || since < at) ? since : at,
            }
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

      if (continuous) {
        if (physical?.status === "completed") {
          for (const parent of updates) {
            if (Status.guards.Suspended(parent.status)) {
              const member = physical.calls.find((c) => c.logicalCallId === parent.logicalCallId)!;

              yield* Replay.bind(
                parent,
                physical.physicalCallId,
                member.reply,
                functions,
                history,
                demand,
              );
            }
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
              ?.some(({ childLogicalCallId }) =>
                Status.guards.Indeterminate(history.logical.get(childLogicalCallId)!.status),
              );

            if (indeterminate) {
              const abandoned = Execution.abandon(call);
              history.logical.set(call.logicalCallId, abandoned);
              byKey.set(call.memoKey, abandoned);
              queued.delete(call.logicalCallId);
              changed = true;
            }
          }
        } while (changed);
      }

      const resolve = Effect.fnUntraced(function* (
        query: Query<Fields>,
        sources: Map<string, readonly unknown[]>,
        existing?: Map<string, number>,
      ) {
        for (const id of inputs(query)) {
          const fn = callTables.get(id);

          if (fn !== undefined && !sources.has(id)) {
            Execution.inspect(fn, history, sources);
          }

          const outbox = deliveryTables.get(id);

          if (outbox && !sources.has(id)) {
            sources.set(
              id,
              id === outbox.physicalCalls.id
                ? Execution.physicalRows(outbox.id, history)
                : history.deliveries
                    .get(outbox.id)!
                    .map(({ deliveryId, changes, attempt, status }) => ({
                      deliveryId,
                      changes,
                      attempt,
                      status,
                    })),
            );
          }
        }

        const lookup = (functionId: string, input: unknown) => {
          const call = demand(functionId, input, continuous ? existing : undefined);

          if (!continuous && existing && !Execution.settled(call)) {
            existing.set(call.memoKey, (existing.get(call.memoKey) ?? 0) + 1);
          }

          return Status.guards.Succeeded(call.status) ? call.status.value : pending;
        };

        return yield* Effect.try({
          try: () =>
            evaluate(
              query,
              sources,
              lookup,
              memoKey,
              () => !continuous && !existing && queued.size > 0,
            ),
          catch: error,
        });
      });

      return { resolve, queued };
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

        const fresh = [...pass.queued.values()].filter(
          (call) => !committed.logical.has(call.logicalCallId),
        );

        if (fresh.length) {
          yield* publish({ updates: fresh });
        }

        for (const id of pass.queued.keys()) {
          const failure = blocked.get(id);

          if (failure) {
            return yield* Effect.failCause(failure);
          }
        }

        return { rows, waiting: pass.queued.size ? changed : undefined };
      });

      const run = Effect.gen(function* () {
        for (let index = 0; ;) {
          const evaluated = yield* withWriterLock(evaluateStep(steps[index]!));

          if (evaluated.waiting) {
            yield* Effect.raceFirst(Deferred.await(evaluated.waiting), worker.stopped);
          } else if (index === ancestors.length) {
            return evaluated.rows;
          } else {
            sources.set(ancestors[index++]!.id, evaluated.rows);
          }
        }
      });

      return yield* Effect.forkIn(run, scope);
    });

    type Write = { outbox: string; delivery: Delivery };

    function prepare({
      updates = [],
      physical,
      rejection,
      writes = [],
      input,
    }: {
      updates?: readonly LogicalCall[];
      physical?: Execution.PhysicalCall;
      rejection?: Cause.Cause<PipelineEngine.EngineError> | undefined;
      writes?: readonly Write[];
      input?: {
        since: number;
        inbox: string;
        receipt: Table<typeof Receipt.Type>;
        events: readonly unknown[];
      };
    }): Effect.Effect<Admission.Change & { commit: string }, PipelineEngine.EngineError> {
      return Effect.gen(function* () {
        const commit = SecureRandom.uuidV4Unsafe();
        const history = copyHistory();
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

        if (physical) {
          history.physical.set(physical.physicalCallId, physical);
        }

        // A worker can return calls from several input positions together.
        // Attribute each new demand to the step that unlocked it, while
        // committing the entire physical reply and its consequences once.
        const groups = Map.groupBy(updates, (call) => call.since);

        const deliveries = Map.groupBy(writes, ({ delivery }) => delivery.since);
        const positions = new Set([...groups.keys(), ...deliveries.keys()]);

        if (input) {
          positions.add(input.since);
        }

        const outputs = new Map<Table<unknown>, readonly unknown[]>();
        const previous = new Map<string, readonly unknown[]>();

        for (const at of [...positions].sort((a, b) => (a ?? Infinity) - (b ?? Infinity))) {
          // When a later input got here first, compare demand on both sides
          // of this transition. The comparison is local to this snapshot.
          const prior =
            at !== undefined && at < position && !input
              ? yield* evaluation(false, undefined, copyHistory(history))
              : undefined;

          const oldSources = new Map(sources);

          for (const { outbox, delivery } of deliveries.get(at) ?? []) {
            const rows = history.deliveries.get(outbox)!;

            history.deliveries.set(
              outbox,
              rows.map((row) => (row.deliveryId === delivery.deliveryId ? delivery : row)),
            );
          }

          const pass = yield* evaluation(true, at, history, groups.get(at), physical);

          const current = new Map(sources);

          for (const item of queries) {
            const existing = prior ? new Map<string, number>() : undefined;

            if (prior) {
              const oldRows = yield* prior.resolve(item.query, oldSources, existing);

              if (pipeline.views.includes(item)) {
                oldSources.set(item.id, oldRows);
              }
            }

            const rows = yield* pass.resolve(item.query, current, existing);
            const relation = results.get(item.query)!;
            outputs.set(relation, rows);

            if (pipeline.views.includes(item)) {
              current.set(item.id, rows);
              continue;
            }

            const before =
              previous.get(item.id) ??
              (yield* Effect.map(db.snapshot(relation), (snapshot) => snapshot.rows));

            previous.set(item.id, rows);

            const changes = yield* Effect.try({
              try: () => difference(rows, before),
              catch: error,
            });

            if (changes.length) {
              history.deliveries.set(item.id, [
                ...history.deliveries.get(item.id)!,
                {
                  deliveryId: SecureRandom.uuidV4Unsafe(),
                  attempt: 0,
                  since: at,
                  changes,
                  status: DeliveryStatus.cases.Queued.make({}),
                },
              ]);
            }
          }
        }

        const write = Effect.gen(function* () {
          const tx = yield* Transaction;

          // An input always advances the position.
          if (input) {
            const { since } = input;
            yield* tx.replace(cursor, [since]);
            yield* tx.insert(input.receipt, { id: commit, since });
            yield* tx.replace(received.get(input.inbox)!, sources.get(input.inbox)!);
          }

          const logical = Map.groupBy(history.logical.values(), (call) => call.functionId);
          const physical = Map.groupBy(history.physical.values(), (call) => call.functionId);

          for (const table of recorded) {
            yield* tx.replace(table.logical, logical.get(table.id) ?? []);
            yield* tx.replace(table.physical, physical.get(table.id) ?? []);
          }

          yield* tx.replace(edges, [...history.dependencies.values()].flat());

          for (const table of destinations.values()) {
            yield* tx.replace(table.rows, history.deliveries.get(table.id)!);
            yield* tx.replace(table.physical, physical.get(table.id) ?? []);
          }

          for (const [relation, rows] of outputs) {
            yield* tx.replace(relation, rows);
          }
        });

        const install = Effect.gen(function* () {
          committed = history;

          if (physical) {
            const ids = physical.calls.map((c) => c.logicalCallId);

            for (const id of ids) {
              preparing.delete(id);
            }

            if (rejection) {
              block(ids, rejection);
            }
          }

          // A later parent can request a shared child that already failed dispatch.
          for (const parent of updates) {
            if (Status.guards.Suspended(parent.status)) {
              const edges = history.dependencies.get(parent.logicalCallId)!;
              const failed = edges.find((edge) => blocked.has(edge.childLogicalCallId));

              if (failed) {
                block([parent.logicalCallId], blocked.get(failed.childLogicalCallId)!);
              }
            }
          }

          wake();
          yield* schedule();
        });

        return { commit, write, install };
      }).pipe(PipelineEngine.EngineError.refail);
    }

    const publish = Effect.fnUntraced(function* (changes: Parameters<typeof prepare>[0]) {
      const { write, install, commit } = yield* prepare(changes);
      yield* db.commit(write).pipe(PipelineEngine.EngineError.refail);
      yield* install;
      return commit;
    });

    function block(ids: readonly string[], cause: Cause.Cause<PipelineEngine.EngineError>) {
      const affected = new Set(ids);

      for (const id of affected) {
        preparing.delete(id);
        blocked.set(id, cause);

        for (const [parent, dependencies] of committed.dependencies) {
          if (dependencies.some((edge) => edge.childLogicalCallId === id)) {
            affected.add(parent);
          }
        }
      }

      wake();
    }

    const retry = (id: string) =>
      destinations.get(id)?.retry ??
      Context.get(procedures.get(id)!.annotations, Fn.Requirements).retry;

    const head = (id: string) => committed.deliveries.get(id)!.find(Outbox.unacknowledged);

    const ready = (call: LogicalCall) =>
      !blocked.has(call.logicalCallId) &&
      (Status.guards.Queued(call.status) ||
        Status.guards.Retrying(call.status) ||
        (Status.guards.Suspended(call.status) && Replay.ready(call, committed)));

    const registration: Admission.Pipeline = {
      running(id) {
        const physical = committed.physical.get(id);
        return physical?.status === "running" ? physical : undefined;
      },
      eligible(id, { logicalCallId, attempt }) {
        if (destinations.has(id)) {
          const row = head(id);
          return (
            row?.deliveryId === logicalCallId &&
            !blocked.has(logicalCallId) &&
            Outbox.ready(row.status) &&
            row.attempt + 1 === attempt &&
            attempt <= retry(id).maxAttempts
          );
        }

        const call = committed.logical.get(logicalCallId);
        return (
          call?.functionId === id &&
          ready(call) &&
          Execution.nextAttempt(call) === attempt &&
          (Status.guards.Suspended(call.status) || attempt <= retry(id).maxAttempts)
        );
      },
      start(physical) {
        const id = physical.functionId;

        if (destinations.has(id)) {
          return prepare({ physical, writes: [{ outbox: id, delivery: Outbox.start(head(id)!) }] });
        }

        const updates = physical.calls.map(({ logicalCallId }) =>
          Execution.start(committed.logical.get(logicalCallId)!),
        );

        return prepare({ physical, updates });
      },
      settle(running, outcome, at) {
        const id = running.functionId;
        const budget = retry(id).maxAttempts;
        const rejection = Dispatch.Outcome.$is("Rejected")(outcome) ? outcome.cause : undefined;

        if (destinations.has(id)) {
          const { physical, delivery } = Outbox.settle(head(id)!, running, outcome, at, budget);
          return prepare({ physical, rejection, writes: [{ outbox: id, delivery }] });
        }

        const physical = Execution.finish(running, outcome, at);

        const updates = physical.calls.map(({ logicalCallId, reply }) => {
          const call = committed.logical.get(logicalCallId)!;
          return rejection ? Execution.reject(call) : Execution.settle(call, reply, budget);
        });

        return prepare({ physical, updates, rejection });
      },
      block,
    };

    function enqueue(
      id: string,
      ids: readonly string[],
      calls: Effect.Effect<readonly Dispatch.Call[], Schema.SchemaError>,
    ) {
      for (const key of ids) {
        preparing.add(key);
      }

      return calls.pipe(
        Effect.flatMap((inputs) =>
          Effect.forEach(
            Map.groupBy(inputs, Execution.delay(retry(id))),
            ([ms, batch]) => {
              const work = worker.locked(worker.enqueue(pipeline.name, procedures.get(id)!, batch));
              return ms > 0 ? Effect.delay(work, ms) : work;
            },
            { concurrency: Dispatch.concurrency, discard: true },
          ),
        ),
        PipelineEngine.EngineError.refail,
        Effect.onErrorIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            worker.locked(
              Effect.sync(() =>
                block(
                  ids.filter((key) => preparing.has(key)),
                  cause,
                ),
              ),
            ),
        ),
        Effect.forkIn(scope),
      );
    }

    const schedule = Effect.fnUntraced(function* () {
      const history = committed;

      const fresh = [...history.logical.values()].filter(
        (call) => !preparing.has(call.logicalCallId) && ready(call),
      );

      for (const [id, group] of Map.groupBy(fresh, (c) => c.functionId)) {
        const ids = group.map((c) => c.logicalCallId);

        const calls = Effect.forEach(group, (call) => Replay.prepare(call, functions, history), {
          concurrency: 1,
        });

        yield* enqueue(id, ids, calls);
      }

      for (const id of destinations.keys()) {
        const row = head(id);

        if (
          !row ||
          !Outbox.ready(row.status) ||
          preparing.has(row.deliveryId) ||
          blocked.has(row.deliveryId)
        ) {
          continue;
        }

        const { deliveryId, changes, attempt } = row;

        yield* enqueue(
          id,
          [deliveryId],
          Effect.succeed([
            {
              logicalCallId: deliveryId,
              input: { deliveryId, changes },
              attempt: attempt + 1,
              wait: attempt > 0,
            },
          ]),
        );
      }
    });

    yield* withWriterLock(
      Effect.gen(function* () {
        const resume: LogicalCall[] = [];
        const leased = new Set<string>();

        function restore(call: Execution.PhysicalCall) {
          if (call.status === "running") {
            if (worker.leased(pipeline.name, call.physicalCallId)) {
              for (const member of call.calls) {
                leased.add(member.logicalCallId);
              }
            } else {
              call = { ...call, status: "indeterminate" };
            }
          }

          committed.physical.set(call.physicalCallId, call);
        }

        const dependencies = yield* db.snapshot(edges);
        committed.dependencies = Map.groupBy(dependencies.rows, (edge) => edge.parentLogicalCallId);

        for (const table of recorded) {
          const physical = yield* db.snapshot(table.physical);

          for (const call of physical.rows) {
            restore(call);
          }

          const { rows } = yield* db.snapshot(table.logical);

          for (const call of rows) {
            committed.logical.set(call.logicalCallId, call);

            if (!Execution.settled(call) && !leased.has(call.logicalCallId)) {
              resume.push(Execution.recover(call, retry(call.functionId).maxAttempts));
            }
          }
        }

        const recovered: Write[] = [];

        for (const outbox of destinations.values()) {
          const { rows } = yield* db.snapshot(outbox.rows);

          committed.deliveries.set(outbox.id, rows);
          const physical = yield* db.snapshot(outbox.physical);

          for (const call of physical.rows) {
            restore(call);
          }

          for (const row of rows) {
            if (leased.has(row.deliveryId)) {
              continue;
            }

            const delivery = Outbox.resume(row, outbox.retry.maxAttempts);

            if (delivery !== row) {
              recovered.push({ outbox: outbox.id, delivery });
            }
          }
        }

        if (resume.length || recovered.length) {
          yield* publish({ updates: resume, writes: recovered });
        } else {
          yield* schedule();
        }

        worker.register(pipeline.name, registration);
      }),
    );

    const awaitThrough = (position: number) =>
      Effect.gen(function* () {
        while (true) {
          let pending = false;

          for (const call of committed.logical.values()) {
            if (call.since === undefined || call.since > position || Execution.settled(call)) {
              continue;
            }

            const failure = blocked.get(call.logicalCallId);

            if (failure) {
              return yield* Effect.failCause(failure);
            }

            pending = true;
          }

          for (const [outbox, rows] of committed.deliveries) {
            const head = rows.find(Outbox.unacknowledged);

            if (
              !head ||
              !rows.some(
                (row) =>
                  row.since !== undefined && row.since <= position && Outbox.unacknowledged(row),
              )
            ) {
              continue;
            }

            if (DeliveryStatus.guards.Failed(head.status)) {
              return yield* error(
                Undeliverable.make({ outbox, deliveryId: head.deliveryId, attempts: head.attempt }),
              );
            }

            const failure = blocked.get(head.deliveryId);

            if (failure) {
              return yield* Effect.failCause(failure);
            }

            pending = true;
          }

          if (!pending) {
            return;
          }

          yield* Deferred.await(changed);
        }
      });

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
        const acceptedId = yield* publish({ input: { since, inbox, receipt: table, events } });
        position = since;
        accepted = { id: acceptedId, since };
      }

      return Object.assign(Effect.raceFirst(awaitThrough(accepted.since), worker.stopped), {
        id: accepted.id,
      });
    });

    return {
      send: (inbox, id, rows) => withWriterLock(send(inbox, id, rows)),
      submit: (query) => Effect.map(withWriterLock(submit(query)), Fiber.join),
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
