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
import * as EngineWriter from "./engineWriter.ts";
import { difference, evaluate, inputs, pending, calledFunctions } from "./evaluate.ts";
import * as Execution from "./execution.ts";
import * as Fn from "./fn.ts";
import * as Invocation from "./invocation.ts";
import { Status } from "./invocation.ts";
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

type History = Invocation.History & { deliveries: Map<string, readonly Delivery[]> };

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
        const { admission, engine } = yield* make(worker);
        const slot = admission.direct(Dispatch.make(invoke));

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
export const layerAssignments = <S extends Worker.Source<Procedure>, E = never, R = never>(
  source: S,
  storage: Layer.Layer<Storage, E, R> = memory,
) =>
  make(source).pipe(
    Effect.map(({ engine, admission }) =>
      Layer.merge(admission.layer, Layer.succeed(PipelineEngine.PipelineEngine, engine)),
    ),
    Layer.unwrap,
    Layer.provide(storage),
  );

const make = Effect.fnUntraced(function* <S extends Worker.Source<Procedure>>(source: S) {
  const db = yield* Storage;
  const writer = yield* EngineWriter.make(db);
  const admission = yield* Admission.make(writer, Worker.from(source));
  const scope = yield* Effect.scope;

  const register = Effect.fnUntraced(function* (pipeline: Pipeline.LogicalPlan) {
    const procedures = new Map<string, Procedure>();

    for (const procedure of [...pipeline.functions, ...pipeline.outboxes]) {
      const rpc = yield* admission.lookup(procedure.id);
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
      invocations: { id: name("history", fn.id), schema: Invocation.Invocation(fn) },
      executionRows: { id: name("physicalCalls", fn.id), schema: Execution.Execution(fn) },
    }));

    const edges = { id: name("dependencies"), schema: Invocation.Dependency };

    const destinations = new Map(
      pipeline.outboxes.map((outbox) => [
        outbox.id,
        {
          ...outbox,
          rows: { id: name("deliveries", outbox.id), schema: Outbox.Delivery(outbox.query) },
          executionRows: {
            id: name("physicalCalls", outbox.id),
            schema: Execution.Execution({ output: Schema.Void, error: Schema.String }),
          },
        },
      ]),
    );

    const deliveryTables = new Map(
      pipeline.outboxes.flatMap((outbox) =>
        [outbox.deliveries, outbox.executions].map((table) => [table.id, outbox] as const),
      ),
    );

    // Plan once per registration, including views with no downstream consumer.
    const plans = [...pipeline.views, ...pipeline.outboxes];
    const results = new Map(plans.map(({ query }) => [query, published(query)]));

    const dependencies = new Map(plans.map((item) => [item.query, calledFunctions(item.query)]));

    const remaining = new Set(plans);

    const callTables = new Map<string, Fn.Logical>();

    for (const fn of pipeline.functions) {
      for (const table of [fn.invocations, fn.executions, fn.dependencies]) {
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
        known.add(outbox.executions.id);
      }

      remaining.delete(ready);
    }

    // A view and an outbox can share stored rows. Only the view names a readable result.
    const views = new Map(pipeline.views.map(({ id, query }) => [id, results.get(query)!]));

    const withWriterLock = <A, E>(work: Effect.Effect<A, E>) =>
      work.pipe(writer.exclusive, PipelineEngine.EngineError.refail);

    // A receipt fences an input prefix. Descendants inherit the position of
    // the work that unlocked them, even when newer inputs have arrived.
    const stored = yield* db.snapshot(cursor).pipe(PipelineEngine.EngineError.refail);
    let position = stored.rows[0] ?? 0;

    // Includes backoff and payload preparation. Running calls live in history.
    const { scheduling } = admission;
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
      invocations: new Map(),
      executions: new Map(),
      dependencies: new Map(),
      deliveries: new Map(),
    };

    function copyHistory(source = committed): History {
      return {
        invocations: new Map(source.invocations),
        executions: new Map(source.executions),
        dependencies: new Map(source.dependencies),
        deliveries: new Map(source.deliveries),
      };
    }

    const evaluation = Effect.fnUntraced(function* (
      continuous: boolean,
      since: number | undefined,
      history: History = copyHistory(),
      updates: readonly Invocation.Invocation[] = [],
      execution?: Execution.Execution,
    ) {
      for (const call of updates) {
        history.invocations.set(call.invocationId, call);
      }

      const byKey = new Map(
        Array.from(history.invocations.values(), (call) => [call.memoKey, call]),
      );

      const queued = new Map<string, Invocation.Invocation>();

      const demand = (functionId: string, input: unknown, existing?: Map<string, number>) => {
        const key = memoKey(functionId, input);
        const previous = byKey.get(key);

        if (previous && Invocation.settled(previous)) {
          return previous;
        }

        // Only a new occurrence can move shared work to an earlier position.
        // Re-reading an unrelated pending row must not extend the earlier wait.
        const copies = existing?.get(key) ?? 0;

        if (copies) {
          existing!.set(key, copies - 1);
        }

        const at = previous?.since;

        const call: Invocation.Invocation = previous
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
              invocationId: SecureRandom.uuidV4Unsafe(),
              attempt: 0,
              status: Invocation.queued,
            };

        byKey.set(key, call);
        history.invocations.set(call.invocationId, call);
        queued.set(call.invocationId, call);
        return call;
      };

      if (continuous) {
        if (execution?.status === "completed") {
          for (const parent of updates) {
            if (Status.guards.Suspended(parent.status)) {
              const member = execution.invocations.find(
                (c) => c.invocationId === parent.invocationId,
              )!;

              yield* Replay.bind(
                parent,
                execution.executionId,
                member.reply,
                functions,
                history,
                demand,
              );
            }
          }
        }

        for (const call of history.invocations.values()) {
          if (Status.guards.Suspended(call.status) || Status.guards.Queued(call.status)) {
            queued.set(call.invocationId, call);
          }
        }

        // An indeterminate child settles its parents. A dispatch error only
        // blocks them until restart, preserving their suspended attempts.
        let changed: boolean;

        do {
          changed = false;

          for (const call of queued.values()) {
            const indeterminate = history.dependencies
              .get(call.invocationId)
              ?.some(({ childInvocationId }) =>
                Status.guards.Indeterminate(history.invocations.get(childInvocationId)!.status),
              );

            if (indeterminate) {
              const abandoned = Invocation.abandon(call);
              history.invocations.set(call.invocationId, abandoned);
              byKey.set(call.memoKey, abandoned);
              queued.delete(call.invocationId);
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
            Invocation.inspect(fn, history, sources);
          }

          const outbox = deliveryTables.get(id);

          if (outbox && !sources.has(id)) {
            sources.set(
              id,
              id === outbox.executions.id
                ? Execution.rows(outbox.id, history)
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

          if (!continuous && existing && !Invocation.settled(call)) {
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
          (call) => !committed.invocations.has(call.invocationId),
        );

        if (fresh.length) {
          yield* publish({ updates: fresh });
        }

        for (const id of pass.queued.keys()) {
          const failure = scheduling.failure(id);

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
            yield* Effect.raceFirst(Deferred.await(evaluated.waiting), writer.stopped);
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
      execution,
      rejection,
      writes = [],
      input,
    }: {
      updates?: readonly Invocation.Invocation[];
      execution?: Execution.Execution;
      rejection?: Cause.Cause<PipelineEngine.EngineError> | undefined;
      writes?: readonly Write[];
      input?: {
        since: number;
        inbox: string;
        receipt: Table<typeof Receipt.Type>;
        events: readonly unknown[];
      };
    }): Effect.Effect<EngineWriter.Change & { commit: string }, PipelineEngine.EngineError> {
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

        if (execution) {
          history.executions.set(execution.executionId, execution);
        }

        // A worker can return calls from several input positions together.
        // Attribute each new demand to the step that unlocked it, while
        // committing the entire execution reply and its consequences once.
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

          const pass = yield* evaluation(true, at, history, groups.get(at), execution);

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

          const invocations = Map.groupBy(history.invocations.values(), (call) => call.functionId);
          const executions = Map.groupBy(history.executions.values(), (call) => call.functionId);

          for (const table of recorded) {
            yield* tx.replace(table.invocations, invocations.get(table.id) ?? []);
            yield* tx.replace(table.executionRows, executions.get(table.id) ?? []);
          }

          yield* tx.replace(edges, [...history.dependencies.values()].flat());

          for (const table of destinations.values()) {
            yield* tx.replace(table.rows, history.deliveries.get(table.id)!);
            yield* tx.replace(table.executionRows, executions.get(table.id) ?? []);
          }

          for (const [relation, rows] of outputs) {
            yield* tx.replace(relation, rows);
          }
        });

        const install = Effect.gen(function* () {
          committed = history;

          if (execution && rejection) {
            block(
              execution.invocations.map((c) => c.invocationId),
              rejection,
            );
          }

          // A later parent can request a shared child that already failed dispatch.
          for (const parent of updates) {
            if (Status.guards.Suspended(parent.status)) {
              const edges = history.dependencies.get(parent.invocationId)!;
              const failed = edges.find((edge) => scheduling.failure(edge.childInvocationId));

              if (failed) {
                block([parent.invocationId], scheduling.failure(failed.childInvocationId)!);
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
      const change = yield* prepare(changes);
      yield* writer.commit(change);
      return change.commit;
    });

    function block(ids: readonly string[], cause: Cause.Cause<PipelineEngine.EngineError>) {
      const affected = new Set(ids);

      for (const id of affected) {
        scheduling.block(id, cause);

        for (const [parent, dependencies] of committed.dependencies) {
          if (dependencies.some((edge) => edge.childInvocationId === id)) {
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

    function next(id: string, invocationId: string) {
      if (scheduling.failure(invocationId)) {
        return;
      }

      if (destinations.has(id)) {
        const row = head(id);
        return row?.deliveryId === invocationId
          ? Invocation.next(row, retry(id), committed)
          : undefined;
      }

      const call = committed.invocations.get(invocationId);
      return call?.functionId === id ? Invocation.next(call, retry(id), committed) : undefined;
    }

    const registration: Admission.Pipeline = {
      running(id) {
        const execution = committed.executions.get(id);
        return execution?.status === "running" ? execution : undefined;
      },
      eligible(id, { invocationId, attempt }) {
        return next(id, invocationId)?.attempt === attempt;
      },
      start(execution) {
        const id = execution.functionId;

        if (destinations.has(id)) {
          return prepare({
            execution,
            writes: [{ outbox: id, delivery: Invocation.start(head(id)!) }],
          });
        }

        const updates = execution.invocations.map(({ invocationId }) =>
          Invocation.start(committed.invocations.get(invocationId)!),
        );

        return prepare({ execution, updates });
      },
      settle(running, outcome, at) {
        const id = running.functionId;
        const budget = retry(id).maxAttempts;
        const rejection = Execution.Outcome.$is("Rejected")(outcome) ? outcome.cause : undefined;

        const outbox = destinations.has(id);

        const execution = Execution.finish(
          running,
          outbox ? Outbox.diagnostic(outcome) : outcome,
          at,
        );

        if (outbox) {
          const row = head(id)!;
          const member = execution.invocations[0];

          if (member.invocationId !== row.deliveryId) {
            throw new Error(`Cannot settle delivery ${row.deliveryId}`);
          }

          const delivery = rejection
            ? Invocation.reject(row)
            : Invocation.settle(row, member.reply, budget);

          return prepare({ execution, rejection, writes: [{ outbox: id, delivery }] });
        }

        const updates = execution.invocations.map(({ invocationId, reply }) => {
          const call = committed.invocations.get(invocationId)!;
          return rejection ? Invocation.reject(call) : Invocation.settle(call, reply, budget);
        });

        return prepare({ execution, updates, rejection });
      },
      block,
    };

    function enqueue(
      id: string,
      ids: readonly string[],
      calls: Effect.Effect<readonly Invocation.Attempt[], Schema.SchemaError>,
    ) {
      for (const key of ids) {
        scheduling.prepare(key);
      }

      return calls.pipe(
        Effect.flatMap((inputs) => admission.enqueue(pipeline.name, procedures.get(id)!, inputs)),
        PipelineEngine.EngineError.refail,
        Effect.onErrorIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            writer.exclusive(
              Effect.sync(() =>
                block(
                  ids.filter((key) => scheduling.has(key)),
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

      const fresh = history.invocations
        .values()
        .filter((call) => !scheduling.has(call.invocationId) && !Invocation.settled(call));

      for (const [id, rows] of Map.groupBy(fresh, (call) => call.functionId)) {
        const group = rows.flatMap((call) => next(id, call.invocationId) ?? []);

        if (!group.length) {
          continue;
        }

        const ids = group.map((c) => c.invocationId);

        const calls = Effect.forEach(group, (call) => Replay.prepare(call, functions, history), {
          concurrency: 1,
        });

        yield* enqueue(id, ids, calls);
      }

      for (const id of destinations.keys()) {
        const row = head(id);

        if (!row || scheduling.has(row.deliveryId)) {
          continue;
        }

        const attempt = next(id, row.deliveryId);

        if (attempt) {
          yield* enqueue(id, [row.deliveryId], Effect.succeed([attempt]));
        }
      }
    });

    yield* withWriterLock(
      Effect.gen(function* () {
        const resume: Invocation.Invocation[] = [];
        const leased = new Set<string>();

        function restore(call: Execution.Execution) {
          if (call.status === "running") {
            if (admission.leased(pipeline.name, call.executionId)) {
              for (const member of call.invocations) {
                leased.add(member.invocationId);
              }
            } else {
              call = { ...call, status: "indeterminate" };
            }
          }

          committed.executions.set(call.executionId, call);
        }

        const dependencies = yield* db.snapshot(edges);
        committed.dependencies = Map.groupBy(dependencies.rows, (edge) => edge.parentInvocationId);

        for (const table of recorded) {
          const executions = yield* db.snapshot(table.executionRows);

          for (const call of executions.rows) {
            restore(call);
          }

          const { rows } = yield* db.snapshot(table.invocations);

          for (const call of rows) {
            committed.invocations.set(call.invocationId, call);

            if (!Invocation.settled(call) && !leased.has(call.invocationId)) {
              resume.push(Invocation.recover(call, retry(call.functionId).maxAttempts));
            }
          }
        }

        const recovered: Write[] = [];

        for (const outbox of destinations.values()) {
          const { rows } = yield* db.snapshot(outbox.rows);

          committed.deliveries.set(outbox.id, rows);
          const executions = yield* db.snapshot(outbox.executionRows);

          for (const call of executions.rows) {
            restore(call);
          }

          for (const row of rows) {
            if (leased.has(row.deliveryId)) {
              continue;
            }

            const delivery = Invocation.recover(row, outbox.retry.maxAttempts);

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

        admission.register(pipeline.name, registration);
      }),
    );

    const awaitThrough = (position: number) =>
      Effect.gen(function* () {
        while (true) {
          let pending = false;

          for (const call of committed.invocations.values()) {
            if (call.since === undefined || call.since > position || Invocation.settled(call)) {
              continue;
            }

            const failure = scheduling.failure(call.invocationId);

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

            const failure = scheduling.failure(head.deliveryId);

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

      return Object.assign(Effect.raceFirst(awaitThrough(accepted.since), writer.stopped), {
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

  return { engine: PipelineEngine.makeUnsafe({ register }), admission };
});
