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
import type { Change } from "./localPipelineEngine.ts";
import * as LogicalCall from "./logicalCall.ts";
import { Status } from "./logicalCall.ts";
import * as Outbox from "./outbox.ts";
import type { Delivery } from "./outbox.ts";
import * as PhysicalCall from "./physicalCall.ts";
import type * as Pipeline from "./pipeline.ts";
import * as PipelineEngine from "./pipelineEngine.ts";
import { Plan, type Fields, type Query } from "./query.ts";
import * as Replay from "./replay.ts";
import { stored, type Table, Transaction, type Storage } from "./storage.ts";
import { encode } from "./value.ts";

type Engine = {
  db: Storage["Service"];
  scope: Scope.Scope;
  exclusive: <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  commit: (change: Change) => Effect.Effect<void, PipelineEngine.EngineError>;
  stopped: Effect.Effect<never, PipelineEngine.EngineError>;
  retry: (id: string) => NonNullable<Fn.ExecutionOptions["retry"]>;
  outstanding: (physicalCallId: string) => boolean;
  schedule: (
    id: string,
    calls: readonly LogicalCall.Attempt[],
    prepare?: (call: LogicalCall.Attempt) => Effect.Effect<LogicalCall.Attempt, Schema.SchemaError>,
  ) => Effect.Effect<void>;
  block: (id: string, cause: Cause.Cause<PipelineEngine.EngineError>) => void;
  failure: (id: string) => Cause.Cause<PipelineEngine.EngineError> | undefined;
};

type History = LogicalCall.History & { deliveries: Map<string, readonly Delivery[]> };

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

  const replies = new Map<string, Table<PhysicalCall.PhysicalCall>>(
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

  // A receipt fences an input prefix. Descendants inherit the position of
  // the work that unlocked them, even when newer inputs have arrived.
  const latest = yield* db.snapshot(cursor).pipe(PipelineEngine.EngineError.refail);
  let position = latest.rows[0] ?? 0;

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
    logicalCalls: new Map(),
    physicalCalls: new Map(),
    dependencies: new Map(),
    deliveries: new Map(),
  };

  function copyHistory(source = committed): History {
    return {
      logicalCalls: new Map(source.logicalCalls),
      physicalCalls: new Map(source.physicalCalls),
      dependencies: new Map(source.dependencies),
      deliveries: new Map(source.deliveries),
    };
  }

  const evaluation = Effect.fnUntraced(function* (
    continuous: boolean,
    since: number | undefined,
    history: History = copyHistory(),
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

      const rows = yield* Effect.try({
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

      // Another query or a later comparison reads these rows back from storage.
      const relation = results.get(query);
      return relation ? yield* stored(relation, rows) : rows;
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
        (call) => !committed.logicalCalls.has(call.logicalCallId),
      );

      if (fresh.length) {
        yield* publish({ updates: fresh });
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

  function prepare({
    updates = [],
    physicalCall,
    rejection,
    writes = [],
    input,
  }: {
    updates?: readonly LogicalCall.LogicalCall[];
    physicalCall?: PhysicalCall.PhysicalCall;
    rejection?: Cause.Cause<PipelineEngine.EngineError> | undefined;
    writes?: readonly Write[];
    input?: {
      id: string;
      since: number;
      inbox: string;
      receipt: Table<typeof Receipt.Type>;
      events: readonly unknown[];
    };
  }): Effect.Effect<Change, PipelineEngine.EngineError> {
    return Effect.gen(function* () {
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
        const events = yield* stored(received.get(input.inbox)!, input.events);
        sources.set(input.inbox, [...previous, ...events]);
      }

      if (physicalCall) {
        history.physicalCalls.set(physicalCall.physicalCallId, physicalCall);
      }

      // A worker can return calls from several input positions together.
      // Attribute each new demand to the step that unlocked it, while
      // committing the entire physical call reply and its consequences once.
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
          const { id, since } = input;
          yield* tx.replace(cursor, [since]);
          yield* tx.insert(input.receipt, { id, since });
          yield* tx.replace(received.get(input.inbox)!, sources.get(input.inbox)!);
        }

        const logicalCalls = Map.groupBy(history.logicalCalls.values(), (call) => call.functionId);

        const physicalCalls = Map.groupBy(
          history.physicalCalls.values(),
          (call) => call.functionId,
        );

        for (const table of recorded) {
          yield* tx.replace(table.logicalCalls, logicalCalls.get(table.id) ?? []);
          yield* tx.replace(table.physicalCallRows, physicalCalls.get(table.id) ?? []);
        }

        yield* tx.replace(edges, [...history.dependencies.values()].flat());

        for (const table of destinations.values()) {
          yield* tx.replace(table.rows, history.deliveries.get(table.id)!);
          yield* tx.replace(table.physicalCallRows, physicalCalls.get(table.id) ?? []);
        }

        for (const [relation, rows] of outputs) {
          yield* tx.replace(relation, rows);
        }
      });

      const install = Effect.gen(function* () {
        committed = history;

        if (physicalCall && rejection) {
          block(
            physicalCall.calls.map((c) => c.logicalCallId),
            rejection,
          );
        }

        // A later parent can request a shared child that already failed dispatch.
        for (const parent of updates) {
          if (Status.guards.Suspended(parent.status)) {
            const edges = history.dependencies.get(parent.logicalCallId)!;
            const failed = edges.find((edge) => engine.failure(edge.childLogicalCallId));

            if (failed) {
              block([parent.logicalCallId], engine.failure(failed.childLogicalCallId)!);
            }
          }
        }

        wake();
        yield* schedule();
      });

      return { write, install };
    }).pipe(PipelineEngine.EngineError.refail);
  }

  const publish = Effect.fnUntraced(function* (changes: Parameters<typeof prepare>[0]) {
    const change = yield* prepare(changes);
    yield* engine.commit(change);
  });

  function block(ids: readonly string[], cause: Cause.Cause<PipelineEngine.EngineError>) {
    const affected = new Set(ids);

    for (const id of affected) {
      engine.block(id, cause);

      for (const [parent, dependencies] of committed.dependencies) {
        if (dependencies.some((edge) => edge.childLogicalCallId === id)) {
          affected.add(parent);
        }
      }
    }

    wake();
  }

  const retry = (id: string) => destinations.get(id)?.retry ?? engine.retry(id);

  const head = (id: string) => committed.deliveries.get(id)!.find(Outbox.unacknowledged);

  function next(id: string, logicalCallId: string) {
    if (engine.failure(logicalCallId)) {
      return;
    }

    if (destinations.has(id)) {
      const row = head(id);
      return row?.deliveryId === logicalCallId
        ? LogicalCall.next(row, retry(id), committed)
        : undefined;
    }

    const call = committed.logicalCalls.get(logicalCallId);
    return call?.functionId === id ? LogicalCall.next(call, retry(id), committed) : undefined;
  }

  const registration = {
    running(id: string) {
      const physicalCall = committed.physicalCalls.get(id);
      return physicalCall?.status === "running" ? physicalCall : undefined;
    },
    eligible(id: string, { logicalCallId, attempt }: LogicalCall.Attempt) {
      return next(id, logicalCallId)?.attempt === attempt;
    },
    start(physicalCall: PhysicalCall.Running) {
      const id = physicalCall.functionId;

      if (destinations.has(id)) {
        return prepare({
          physicalCall,
          writes: [{ outbox: id, delivery: LogicalCall.start(head(id)!) }],
        });
      }

      const updates = physicalCall.calls.map(({ logicalCallId }) =>
        LogicalCall.start(committed.logicalCalls.get(logicalCallId)!),
      );

      return prepare({ physicalCall, updates });
    },
    settle: Effect.fnUntraced(function* (
      running: PhysicalCall.Running,
      outcome: PhysicalCall.Outcome,
      at: number,
    ) {
      const id = running.functionId;
      const budget = retry(id).maxAttempts;
      const rejection = PhysicalCall.Outcome.$is("Rejected")(outcome) ? outcome.cause : undefined;

      const outbox = destinations.has(id);

      const [physicalCall] = yield* stored(replies.get(id)!, [
        PhysicalCall.finish(running, outbox ? Outbox.diagnostic(outcome) : outcome, at),
      ]);

      if (outbox) {
        const row = head(id)!;
        const member = physicalCall.calls[0];

        if (member.logicalCallId !== row.deliveryId) {
          return yield* Effect.die(new Error(`Cannot settle delivery ${row.deliveryId}`));
        }

        const delivery = rejection
          ? LogicalCall.reject(row)
          : LogicalCall.settle(row, member.reply, budget);

        return yield* prepare({ physicalCall, rejection, writes: [{ outbox: id, delivery }] });
      }

      const updates = physicalCall.calls.map(({ logicalCallId, reply }) => {
        const call = committed.logicalCalls.get(logicalCallId)!;
        return rejection ? LogicalCall.reject(call) : LogicalCall.settle(call, reply, budget);
      });

      return yield* prepare({ physicalCall, updates, rejection });
    }, PipelineEngine.EngineError.refail),
    block,
  };

  const schedule = Effect.fnUntraced(function* () {
    const history = committed;

    const fresh = history.logicalCalls.values().filter((call) => !LogicalCall.settled(call));

    for (const [id, rows] of Map.groupBy(fresh, (call) => call.functionId)) {
      const group = rows.flatMap((call) => next(id, call.logicalCallId) ?? []);

      yield* engine.schedule(id, group, (call) => Replay.prepare(call, functions, history));
    }

    for (const id of destinations.keys()) {
      const row = head(id);

      const attempt = row && next(id, row.deliveryId);

      if (attempt) {
        yield* engine.schedule(id, [attempt]);
      }
    }
  });

  const resume: LogicalCall.LogicalCall[] = [];
  const leased = new Set<string>();

  function restore(call: PhysicalCall.PhysicalCall) {
    if (call.status === "running") {
      if (engine.outstanding(call.physicalCallId)) {
        for (const member of call.calls) {
          leased.add(member.logicalCallId);
        }
      } else {
        call = { ...call, status: "indeterminate" };
      }
    }

    committed.physicalCalls.set(call.physicalCallId, call);
  }

  const restoredEdges = yield* db.snapshot(edges);
  committed.dependencies = Map.groupBy(restoredEdges.rows, (edge) => edge.parentLogicalCallId);

  for (const table of recorded) {
    const physicalCalls = yield* db.snapshot(table.physicalCallRows);

    for (const call of physicalCalls.rows) {
      restore(call);
    }

    const { rows } = yield* db.snapshot(table.logicalCalls);

    for (const call of rows) {
      committed.logicalCalls.set(call.logicalCallId, call);

      if (!LogicalCall.settled(call) && !leased.has(call.logicalCallId)) {
        resume.push(LogicalCall.recover(call, retry(call.functionId).maxAttempts));
      }
    }
  }

  const recovered: Write[] = [];

  for (const outbox of destinations.values()) {
    const { rows } = yield* db.snapshot(outbox.rows);

    committed.deliveries.set(outbox.id, rows);
    const physicalCalls = yield* db.snapshot(outbox.physicalCallRows);

    for (const call of physicalCalls.rows) {
      restore(call);
    }

    for (const row of rows) {
      if (leased.has(row.deliveryId)) {
        continue;
      }

      const delivery = LogicalCall.recover(row, outbox.retry.maxAttempts);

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

  const awaitThrough = (position: number) =>
    Effect.gen(function* () {
      while (true) {
        let pending = false;

        for (const call of committed.logicalCalls.values()) {
          if (call.since === undefined || call.since > position || LogicalCall.settled(call)) {
            continue;
          }

          const failure = engine.failure(call.logicalCallId);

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

          const failure = engine.failure(head.deliveryId);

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

  const send = Effect.fnUntraced(function* (inbox: string, id: string, events: readonly unknown[]) {
    const table = receipt(inbox, id);

    const {
      rows: [seen],
    } = yield* db.snapshot(table);

    let accepted = seen;

    if (!accepted) {
      const since = position + 1;
      accepted = { id: SecureRandom.uuidV4Unsafe(), since };
      yield* publish({ input: { ...accepted, inbox, receipt: table, events } });
      position = since;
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
