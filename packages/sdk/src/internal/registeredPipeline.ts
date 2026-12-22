import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { Status as DeliveryStatus, Undeliverable } from "../Outbox.ts";
import { difference, evaluate, inputs, pending, calledFunctions } from "./evaluate.ts";
import * as Fn from "./fn.ts";
import * as LogicalCall from "./logicalCall.ts";
import { Status } from "./logicalCall.ts";
import * as Outbox from "./outbox.ts";
import type { Delivery } from "./outbox.ts";
import * as PhysicalCall from "./physicalCall.ts";
import type * as Pipeline from "./pipeline.ts";
import * as PipelineEngine from "./pipelineEngine.ts";
import { Plan, type Fields, type Query } from "./query.ts";
import * as Replay from "./replay.ts";
import { type DatabaseError, type Table, Transaction, type Storage } from "./storage.ts";
import { encode } from "./value.ts";

type Engine = {
  db: Storage["Service"];
  scope: Scope.Scope;
  exclusive: <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  wake: () => void;
  stopped: Effect.Effect<never, PipelineEngine.EngineError>;
  retry: (id: string) => NonNullable<Fn.ExecutionOptions["retry"]>;
  // The physical calls that an outbound worker can still report.
  leased: Effect.Effect<ReadonlySet<string>, DatabaseError>;
  schedule: (
    id: string,
    calls: readonly LogicalCall.Attempt[],
    prepare?: (call: LogicalCall.Attempt) => Effect.Effect<LogicalCall.Attempt, Schema.SchemaError>,
  ) => Effect.Effect<void>;
  block: (id: string, cause: Cause.Cause<PipelineEngine.EngineError>) => void;
  failure: (id: string) => Cause.Cause<PipelineEngine.EngineError> | undefined;
};

type History = LogicalCall.History & { deliveries: Map<string, readonly Delivery[]> };
type Rejection = { ids: readonly string[]; cause: Cause.Cause<PipelineEngine.EngineError> };

const error = (cause: unknown) => PipelineEngine.EngineError.make({ cause });
const Receipt = Schema.Struct({ id: Schema.String, since: Schema.Int });

const planId = ({ [Plan]: { from, steps, select } }: Query<Fields>) =>
  encode([from, steps, select]);

export const make = Effect.fnUntraced(function* (pipeline: Pipeline.LogicalPlan, engine: Engine) {
  const { db } = engine;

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
    logicalCalls: { id: name("history", fn.id), schema: LogicalCall.LogicalCall(fn) },
    physicalCallRows: { id: name("physicalCalls", fn.id), schema: PhysicalCall.PhysicalCall(fn) },
  }));

  const edges = { id: name("dependencies"), schema: LogicalCall.Dependency };

  const destinations = new Map(
    pipeline.outboxes.map((outbox) => [
      outbox.id,
      {
        ...outbox,
        rows: { id: name("deliveries", outbox.id), schema: Outbox.Delivery(outbox.query) },
        physicalCallRows: {
          id: name("physicalCalls", outbox.id),
          schema: PhysicalCall.PhysicalCall({ output: Schema.Void, error: Schema.String }),
        },
      },
    ]),
  );

  const physicalTables = new Map<string, Table<PhysicalCall.PhysicalCall>>(
    [...recorded, ...destinations.values()].map((table) => [table.id, table.physicalCallRows]),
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

  const withWriterLock = <A, E>(work: Effect.Effect<A, E>) =>
    work.pipe(engine.exclusive, PipelineEngine.EngineError.refail);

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

  const load = Effect.fnUntraced(function* (read: Storage["Service"]["rows"]) {
    const dependencies = yield* read(edges);

    const history: History = {
      logicalCalls: new Map(),
      physicalCalls: new Map(),
      dependencies: Map.groupBy(dependencies, (edge) => edge.parentLogicalCallId),
      deliveries: new Map(),
    };

    for (const table of recorded) {
      for (const call of yield* read(table.logicalCalls)) {
        history.logicalCalls.set(call.logicalCallId, call);
      }
    }

    for (const table of physicalTables.values()) {
      for (const call of yield* read(table)) {
        history.physicalCalls.set(call.physicalCallId, call);
      }
    }

    for (const outbox of destinations.values()) {
      const rows = yield* read(outbox.rows);
      history.deliveries.set(outbox.id, rows);
    }

    return history;
  });

  const copyHistory = (source: History): History => ({
    logicalCalls: new Map(source.logicalCalls),
    physicalCalls: new Map(source.physicalCalls),
    dependencies: new Map(source.dependencies),
    deliveries: new Map(source.deliveries),
  });

  const evaluation = Effect.fnUntraced(function* (
    continuous: boolean,
    since: number | undefined,
    history: History,
    updates: readonly LogicalCall.LogicalCall[] = [],
    physicalCall?: PhysicalCall.PhysicalCall,
  ) {
    for (const call of updates) {
      history.logicalCalls.set(call.logicalCallId, call);
    }

    const byKey = new Map(
      Array.from(history.logicalCalls.values(), (call) => [call.memoKey, call]),
    );

    const queued = new Map<string, LogicalCall.LogicalCall>();

    const demand = (functionId: string, input: unknown, existing?: Map<string, number>) => {
      const key = memoKey(functionId, input);
      const previous = byKey.get(key);

      if (previous && LogicalCall.settled(previous)) {
        return previous;
      }

      // Only a new occurrence can move shared work to an earlier position.
      // Re-reading an unrelated pending row must not extend the earlier wait.
      const copies = existing?.get(key) ?? 0;

      if (copies) {
        existing!.set(key, copies - 1);
      }

      const at = previous?.since;

      const call: LogicalCall.LogicalCall = previous
        ? {
            ...previous,
            since: !copies && since !== undefined && (at === undefined || since < at) ? since : at,
          }
        : {
            functionId,
            input,
            memoKey: key,
            since,
            logicalCallId: SecureRandom.uuidV4Unsafe(),
            attempt: 0,
            status: LogicalCall.queued,
          };

      byKey.set(key, call);
      history.logicalCalls.set(call.logicalCallId, call);
      queued.set(call.logicalCallId, call);
      return call;
    };

    if (continuous) {
      if (physicalCall?.status === "completed") {
        for (const parent of updates) {
          if (Status.guards.Suspended(parent.status)) {
            const member = physicalCall.calls.find(
              (c) => c.logicalCallId === parent.logicalCallId,
            )!;

            yield* Replay.bind(
              parent,
              physicalCall.physicalCallId,
              member.reply,
              functions,
              history,
              demand,
            );
          }
        }
      }

      for (const call of history.logicalCalls.values()) {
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
          // A running or retrying child that a parent just requested still owns its outcome.
          if (!Status.guards.Suspended(call.status) && !Status.guards.Queued(call.status)) {
            continue;
          }

          const indeterminate = history.dependencies
            .get(call.logicalCallId)
            ?.some(({ childLogicalCallId }) =>
              Status.guards.Indeterminate(history.logicalCalls.get(childLogicalCallId)!.status),
            );

          if (indeterminate) {
            const abandoned = LogicalCall.abandon(call);
            history.logicalCalls.set(call.logicalCallId, abandoned);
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
          LogicalCall.inspect(fn, history, sources);
        }

        const outbox = deliveryTables.get(id);

        if (outbox && !sources.has(id)) {
          sources.set(
            id,
            id === outbox.physicalCalls.id
              ? PhysicalCall.rows(outbox.id, history)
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

        if (!continuous && existing && !LogicalCall.settled(call)) {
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
        const rows = yield* db.rows(inbox);
        sources.set(source, rows);
      }
    }

    const steps = [...ancestors.map((item) => item.query), query];

    const evaluateStep = Effect.fnUntraced(function* (target: Query<Fields>) {
      const history = yield* load(db.rows);
      const known = new Set(history.logicalCalls.keys());
      const pass = yield* evaluation(false, undefined, history);
      const rows = yield* pass.resolve(target, sources);

      const fresh = [...pass.queued.values()].filter((call) => !known.has(call.logicalCallId));

      if (fresh.length) {
        yield* publish(advance({ updates: fresh }));
      }

      for (const id of pass.queued.keys()) {
        const failure = engine.failure(id);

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
          yield* Effect.raceFirst(Deferred.await(evaluated.waiting), engine.stopped);
        } else if (index === ancestors.length) {
          return evaluated.rows;
        } else {
          sources.set(ancestors[index++]!.id, evaluated.rows);
        }
      }
    });

    return yield* Effect.forkIn(run, engine.scope);
  });

  type Write = { outbox: string; delivery: Delivery };

  // Applies one transition with everything that follows from it: new demand,
  // view rows and deliveries. Returns the history for `follow`.
  const advance = Effect.fnUntraced(function* ({
    updates = [],
    physicalCall,
    writes = [],
    input,
  }: {
    updates?: readonly LogicalCall.LogicalCall[];
    physicalCall?: PhysicalCall.PhysicalCall;
    writes?: readonly Write[];
    input?: { inbox: string; receipt: typeof Receipt.Type; events: readonly unknown[] };
  }) {
    const tx = yield* Transaction;
    const history = yield* load(tx.rows);
    const [position = 0] = yield* tx.rows(cursor);

    if (input) {
      const table = received.get(input.inbox);

      if (!table) {
        return yield* error(`Unknown inbox: ${input.inbox}`);
      }

      yield* Effect.try({ try: () => encode(input.events), catch: error });
      const previous = yield* tx.rows(table);
      yield* tx.replace(table, [...previous, ...input.events]);
      yield* tx.replace(cursor, [input.receipt.since]);
    }

    const sources = new Map<string, readonly unknown[]>();

    for (const [source, table] of received) {
      const rows = yield* tx.rows(table);
      sources.set(source, rows);
    }

    // A worker can return calls from several input positions together.
    // Attribute each new demand to the step that unlocked it, while
    // recording the entire physical call reply and its consequences once.
    const groups = Map.groupBy(updates, (call) => call.since);

    const deliveries = Map.groupBy(writes, ({ delivery }) => delivery.since);
    const positions = new Set([...groups.keys(), ...deliveries.keys()]);

    if (input) {
      positions.add(input.receipt.since);
    }

    // A view can share an outbox's relation, so read these before any write.
    const published = new Map<string, readonly unknown[]>();

    for (const outbox of destinations.values()) {
      const rows = yield* tx.rows(results.get(outbox.query)!);
      published.set(outbox.id, rows);
    }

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

      const pass = yield* evaluation(true, at, history, groups.get(at), physicalCall);

      const current = new Map(sources);

      for (const item of queries) {
        const existing = prior ? new Map<string, number>() : undefined;

        if (prior) {
          const oldRows = yield* prior.resolve(item.query, oldSources, existing);

          if (pipeline.views.includes(item)) {
            oldSources.set(item.id, oldRows);
          }
        }

        const relation = results.get(item.query)!;
        const resolved = yield* pass.resolve(item.query, current, existing);
        yield* tx.replace(relation, resolved);
        const rows = yield* tx.rows(relation);

        if (pipeline.views.includes(item)) {
          current.set(item.id, rows);
          continue;
        }

        const before = published.get(item.id)!;
        published.set(item.id, rows);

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

    const logicalCalls = Map.groupBy(history.logicalCalls.values(), (call) => call.functionId);

    for (const table of recorded) {
      yield* tx.replace(table.logicalCalls, logicalCalls.get(table.id) ?? []);
    }

    for (const outbox of destinations.values()) {
      yield* tx.replace(outbox.rows, history.deliveries.get(outbox.id)!);
    }

    yield* tx.replace(edges, [...history.dependencies.values()].flat());
    return history;
  });

  // Starts whatever a finished transaction made ready.
  const follow = Effect.fnUntraced(function* (history: History, rejection?: Rejection) {
    if (rejection) {
      block(rejection.ids, rejection.cause, history);
    }

    // A later parent can request a shared child that already failed dispatch.
    for (const { logicalCallId, status } of history.logicalCalls.values()) {
      if (Status.guards.Suspended(status) && !engine.failure(logicalCallId)) {
        const failed = history.dependencies
          .get(logicalCallId)!
          .find((edge) => engine.failure(edge.childLogicalCallId));

        if (failed) {
          block([logicalCallId], engine.failure(failed.childLogicalCallId)!, history);
        }
      }
    }

    wake();
    engine.wake();
    yield* schedule(history);
  });

  const publish = <E>(step: Effect.Effect<History, E, Transaction>) =>
    db.commit(step).pipe(Effect.flatMap((history) => follow(history)));

  function block(
    ids: readonly string[],
    cause: Cause.Cause<PipelineEngine.EngineError>,
    history: History,
  ) {
    const affected = new Set(ids);

    for (const id of affected) {
      engine.block(id, cause);

      for (const [parent, dependencies] of history.dependencies) {
        if (dependencies.some((edge) => edge.childLogicalCallId === id)) {
          affected.add(parent);
        }
      }
    }

    wake();
  }

  const retry = (id: string) => destinations.get(id)?.retry ?? engine.retry(id);

  const head = (id: string, history: History) =>
    history.deliveries.get(id)!.find(Outbox.unacknowledged);

  function next(id: string, logicalCallId: string, history: History) {
    if (engine.failure(logicalCallId)) {
      return;
    }

    if (destinations.has(id)) {
      const row = head(id, history);
      return row?.deliveryId === logicalCallId
        ? LogicalCall.next(row, retry(id), history)
        : undefined;
    }

    const call = history.logicalCalls.get(logicalCallId);
    return call?.functionId === id ? LogicalCall.next(call, retry(id), history) : undefined;
  }

  const registration = {
    running: Effect.gen(function* () {
      const running = new Map<string, PhysicalCall.Running>();

      for (const table of physicalTables.values()) {
        for (const call of yield* db.rows(table)) {
          if (call.status === "running") {
            running.set(call.physicalCallId, call);
          }
        }
      }

      return running;
    }),
    // The IDs of the given attempts that can still start.
    eligible: Effect.fnUntraced(function* (id: string, calls: readonly LogicalCall.Attempt[]) {
      const history = yield* load(db.rows);

      return new Set(
        calls
          .filter((call) => next(id, call.logicalCallId, history)?.attempt === call.attempt)
          .map((call) => call.logicalCallId),
      );
    }),
    start: Effect.fnUntraced(function* (physicalCall: PhysicalCall.Running) {
      const tx = yield* Transaction;
      const id = physicalCall.functionId;
      const history = yield* load(tx.rows);
      yield* tx.insert(physicalTables.get(id)!, physicalCall);

      if (destinations.has(id)) {
        const delivery = LogicalCall.start(head(id, history)!);
        return yield* advance({ physicalCall, writes: [{ outbox: id, delivery }] });
      }

      const updates = physicalCall.calls.map(({ logicalCallId }) =>
        LogicalCall.start(history.logicalCalls.get(logicalCallId)!),
      );

      return yield* advance({ physicalCall, updates });
    }),
    settle: Effect.fnUntraced(function* (
      running: PhysicalCall.Running,
      outcome: PhysicalCall.Outcome,
      at: number,
    ) {
      const tx = yield* Transaction;
      const id = running.functionId;
      const budget = retry(id).maxAttempts;
      const rejected = PhysicalCall.Outcome.$is("Rejected")(outcome);
      const outbox = destinations.has(id);
      const history = yield* load(tx.rows);

      const table = physicalTables.get(id)!;

      const finished = PhysicalCall.finish(
        running,
        outbox ? Outbox.diagnostic(outcome) : outcome,
        at,
      );

      const same = (call: PhysicalCall.PhysicalCall) =>
        call.physicalCallId === running.physicalCallId;

      const calls = yield* tx.rows(table);

      yield* tx.replace(
        table,
        calls.map((call) => (same(call) ? finished : call)),
      );

      const settled = yield* tx.rows(table);
      const physicalCall = settled.find(same)!;

      if (outbox) {
        const row = head(id, history)!;
        const member = physicalCall.calls[0];

        if (member.logicalCallId !== row.deliveryId) {
          return yield* Effect.die(new Error(`Cannot settle delivery ${row.deliveryId}`));
        }

        const delivery = rejected
          ? LogicalCall.reject(row)
          : LogicalCall.settle(row, member.reply, budget);

        return yield* advance({ physicalCall, writes: [{ outbox: id, delivery }] });
      }

      const updates = physicalCall.calls.map(({ logicalCallId, reply }) => {
        const call = history.logicalCalls.get(logicalCallId)!;
        return rejected ? LogicalCall.reject(call) : LogicalCall.settle(call, reply, budget);
      });

      return yield* advance({ physicalCall, updates });
    }),
    follow,
    block: (ids: readonly string[], cause: Cause.Cause<PipelineEngine.EngineError>) =>
      Effect.map(load(db.rows), (history) => block(ids, cause, history)),
  };

  const schedule = Effect.fnUntraced(function* (history: History) {
    const fresh = history.logicalCalls.values().filter((call) => !LogicalCall.settled(call));

    for (const [id, rows] of Map.groupBy(fresh, (call) => call.functionId)) {
      const group = rows.flatMap((call) => next(id, call.logicalCallId, history) ?? []);

      yield* engine.schedule(id, group, (call) => Replay.prepare(call, functions, history));
    }

    for (const id of destinations.keys()) {
      const row = head(id, history);

      const attempt = row && next(id, row.deliveryId, history);

      if (attempt) {
        yield* engine.schedule(id, [attempt]);
      }
    }
  });

  // A restart loses the reply channel of every running call without a lease.
  const reopened = yield* load(db.rows);
  const leased = yield* engine.leased;
  const waiting = new Set<string>();
  const interrupted = new Set<string>();

  for (const call of reopened.physicalCalls.values()) {
    if (call.status !== "running") {
      continue;
    }

    if (leased.has(call.physicalCallId)) {
      for (const member of call.calls) {
        waiting.add(member.logicalCallId);
      }
    } else {
      interrupted.add(call.physicalCallId);
    }
  }

  const updates = [...reopened.logicalCalls.values()]
    .filter((call) => !LogicalCall.settled(call) && !waiting.has(call.logicalCallId))
    .map((call) => LogicalCall.recover(call, retry(call.functionId).maxAttempts));

  const writes = [...reopened.deliveries].flatMap(([outbox, rows]) =>
    rows.flatMap((row): Write[] => {
      const delivery = waiting.has(row.deliveryId)
        ? row
        : LogicalCall.recover(row, retry(outbox).maxAttempts);

      return delivery === row ? [] : [{ outbox, delivery }];
    }),
  );

  if (updates.length || writes.length) {
    yield* publish(
      Effect.gen(function* () {
        const tx = yield* Transaction;

        for (const table of physicalTables.values()) {
          const calls = yield* tx.rows(table);

          yield* tx.replace(
            table,
            calls.map((call) =>
              call.status === "running" && interrupted.has(call.physicalCallId)
                ? { ...call, status: "indeterminate" as const }
                : call,
            ),
          );
        }

        return yield* advance({ updates, writes });
      }),
    );
  } else {
    yield* follow(reopened);
  }

  // Whether calls or deliveries from the inputs through `position` remain.
  // The writer lock keeps a step from landing between these reads.
  const unfinished = Effect.fnUntraced(function* (position: number) {
    const history = yield* load(db.rows);
    let pending = false;

    for (const call of history.logicalCalls.values()) {
      if (call.since === undefined || call.since > position || LogicalCall.settled(call)) {
        continue;
      }

      const failure = engine.failure(call.logicalCallId);

      if (failure) {
        return yield* Effect.failCause(failure);
      }

      pending = true;
    }

    for (const [outbox, rows] of history.deliveries) {
      const head = rows.find(Outbox.unacknowledged);

      if (
        !head ||
        !rows.some(
          (row) => row.since !== undefined && row.since <= position && Outbox.unacknowledged(row),
        )
      ) {
        continue;
      }

      if (DeliveryStatus.guards.Failed(head.status)) {
        return yield* error(
          Undeliverable.make({ outbox, deliveryId: head.deliveryId, attempts: head.attempt }),
        );
      }

      const failure = engine.failure(head.deliveryId);

      if (failure) {
        return yield* Effect.failCause(failure);
      }

      pending = true;
    }

    return pending ? changed : undefined;
  }, withWriterLock);

  const awaitThrough = Effect.fnUntraced(function* (position: number) {
    for (;;) {
      const waiting = yield* unfinished(position);

      if (!waiting) {
        return;
      }

      yield* Deferred.await(waiting);
    }
  });

  const send = Effect.fnUntraced(function* (inbox: string, id: string, events: readonly unknown[]) {
    const table = receipt(inbox, id);
    let [accepted] = yield* db.rows(table);

    if (!accepted) {
      // A receipt fences an input prefix. Descendants inherit the position of
      // the work that unlocked them, even when newer inputs have arrived.
      const [position = 0] = yield* db.rows(cursor);
      const fresh = { id: SecureRandom.uuidV4Unsafe(), since: position + 1 };
      accepted = fresh;

      yield* publish(
        Effect.gen(function* () {
          const tx = yield* Transaction;
          yield* tx.insert(table, fresh);
          return yield* advance({ input: { inbox, receipt: fresh, events } });
        }),
      );
    }

    return Object.assign(Effect.raceFirst(awaitThrough(accepted.since), engine.stopped), {
      id: accepted.id,
    });
  });

  const operations = {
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

  return { ...registration, plan: pipeline, operations };
});
