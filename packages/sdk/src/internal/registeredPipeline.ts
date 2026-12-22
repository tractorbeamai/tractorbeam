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
import { demand as demandOf } from "./demand.ts";
import { difference, evaluate, inputs, pending, calledFunctions } from "./evaluate.ts";
import * as Fn from "./fn.ts";
import * as LogicalCall from "./logicalCall.ts";
import { Status } from "./logicalCall.ts";
import * as Outbox from "./outbox.ts";
import type { Delivery } from "./outbox.ts";
import * as PhysicalCall from "./physicalCall.ts";
import type * as Pipeline from "./pipeline.ts";
import * as PipelineEngine from "./pipelineEngine.ts";
import { eq, from, Plan, type Fields, type Query } from "./query.ts";
import * as Replay from "./replay.ts";
import {
  type Answers,
  type DatabaseError,
  type Relation,
  table,
  Transaction,
  type Storage,
  type Table,
  type View,
} from "./storage.ts";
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

type History = LogicalCall.History & {
  deliveries: Map<string, readonly Delivery[]>;
  // The latest input's position and the next sequence number.
  position: number;
  sequence: number;
};

type Reads = Pick<Storage["Service"], "get" | "query">;
type Rejection = { ids: readonly string[]; cause: Cause.Cause<PipelineEngine.EngineError> };

const error = (cause: unknown) => PipelineEngine.EngineError.make({ cause });

const Receipt = Schema.Struct({
  inbox: Schema.String,
  batch: Schema.String,
  id: Schema.String,
  since: Schema.Int,
});

const inOrder = (a: { sequence: number }, b: { sequence: number }) => a.sequence - b.sequence;

// Keeps a "/" inside a name from reading as a separator.
const escape = (part: string) => part.replaceAll("%", "%25").replaceAll("/", "%2F");

const planId = ({ [Plan]: { from, steps, select } }: Query<Fields>) =>
  encode([from, steps, select]);

export const make = Effect.fnUntraced(function* (pipeline: Pipeline.LogicalPlan, engine: Engine) {
  const { db } = engine;

  // TODO: Check plan compatibility and migrate retained state on upgrades.
  // Deployment revisions must not reset receipts or pending deliveries.
  const name = (kind: string, ...id: readonly string[]) =>
    [pipeline.name, kind, ...id].map(escape).join("/");

  // Every relation the engine stores, with the schema storage encodes it
  // with. A function's calls and an outbox's deliveries get their own
  // tables so each table has one row type.
  const clock = table(
    name("clock"),
    Schema.Struct({ position: Schema.Int, sequence: Schema.Int }),
    {
      key: () => "",
    },
  );

  const receipts = table(name("batches"), Receipt, {
    key: ({ inbox, batch }) => encode([inbox, batch]),
  });

  const received = new Map(
    pipeline.inboxes.map(({ id, schema }) => {
      const row = Schema.Struct({
        since: Schema.Int,
        index: Schema.Int,
        event: Schema.toType(schema),
      });

      const events = table(name("inbox", id), row, {
        key: ({ since, index }) => encode([since, index]),
      });

      return [id, { table: events, all: from(events).select((row) => row) }];
    }),
  );

  const physicalCalls = (id: string, fn: Parameters<typeof PhysicalCall.PhysicalCall>[0]) => {
    const rows = table(name("physicalCalls", id), PhysicalCall.PhysicalCall(fn), {
      key: (call) => call.physicalCallId,
    });

    return {
      table: rows,
      all: from(rows).select((call) => call),
      running: from(rows)
        .where((call) => eq(call.status, "running"))
        .select((call) => call),
    };
  };

  const recorded = new Map(
    pipeline.functions.map((fn) => {
      const calls = table(name("calls", fn.id), LogicalCall.LogicalCall(fn), {
        key: (call) => call.logicalCallId,
      });

      return [
        fn.id,
        {
          table: calls,
          all: from(calls).select((call) => call),
          // The requests this function's calls made.
          edges: table(name("dependencies", fn.id), LogicalCall.Dependency, {
            key: ({ parentLogicalCallId, sequence }) => encode([parentLogicalCallId, sequence]),
          }),
        },
      ];
    }),
  );

  const destinations = new Map(
    pipeline.outboxes.map((outbox) => {
      const deliveries = table(name("deliveries", outbox.id), Outbox.Delivery(outbox.query), {
        key: (delivery) => delivery.deliveryId,
      });

      return [
        outbox.id,
        {
          ...outbox,
          table: deliveries,
          all: from(deliveries).select((delivery) => delivery),
        },
      ];
    }),
  );

  const physicalTables = new Map([
    ...pipeline.functions.map((fn) => [fn.id, physicalCalls(fn.id, fn)] as const),
    ...pipeline.outboxes.map(
      ({ id }) => [id, physicalCalls(id, { output: Schema.Void, error: Schema.String })] as const,
    ),
  ]);

  const deliveryTables = new Map(
    pipeline.outboxes.flatMap((outbox) =>
      [outbox.deliveries, outbox.physicalCalls].map((table) => [table.id, outbox] as const),
    ),
  );

  // Plan once per registration, including views with no downstream consumer.
  const plans = [...pipeline.views, ...pipeline.outboxes];

  // What each name in a query refers to in storage.
  const sources = new Map<string, Relation | View<unknown>>();

  for (const [id, { table }] of received) {
    sources.set(id, { table, row: ({ event }) => event });
  }

  for (const fn of pipeline.functions) {
    const { table, edges } = recorded.get(fn.id)!;
    sources.set(fn.logicalCalls.id, { table, row: LogicalCall.row });
    sources.set(fn.dependencies.id, { table: edges, row: LogicalCall.dependencyRow });

    sources.set(fn.physicalCalls.id, {
      table: physicalTables.get(fn.id)!.table,
      row: PhysicalCall.row,
    });
  }

  for (const outbox of destinations.values()) {
    sources.set(outbox.deliveries.id, { table: outbox.table, row: Outbox.row });

    sources.set(outbox.physicalCalls.id, {
      table: physicalTables.get(outbox.id)!.table,
      row: PhysicalCall.row,
    });
  }

  const answers = new Map(
    pipeline.functions.map((fn): [string, Answers] => [
      fn.id,
      {
        table: recorded.get(fn.id)!.table,
        key: (input) => Fn.memoKey(fn, input),
        answer: ({ memoKey, status }: LogicalCall.LogicalCall) =>
          Status.guards.Succeeded(status) ? { key: memoKey, value: status.value } : undefined,
      },
    ]),
  );

  // Equal queries share one stored result.
  const installed = new Map<string, View<unknown>>();

  const results = new Map(
    plans.map(({ query }) => {
      const id = name("query", planId(query));
      const schema = Schema.toType(query.schema);
      const view = installed.get(id) ?? { id, schema, query, sources, answers };
      installed.set(id, view);
      return [query, view];
    }),
  );

  for (const { id, query } of pipeline.views) {
    sources.set(id, results.get(query)!);
  }

  // The key of each call the installed queries need.
  const needs = plans.flatMap(({ query }) =>
    demandOf(query[Plan]).map(({ uses }): View<{ readonly key: string }> => {
      const schema = Schema.Struct({ key: Schema.String });
      const plan = { ...uses, select: { key: uses.select["key"]! } };
      return { id: name("demand"), schema, query: { schema, [Plan]: plan }, sources, answers };
    }),
  );

  // The calls each running finite query waits for.
  const awaited = new Set<ReadonlySet<string>>();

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

  yield* db.define(
    clock,
    receipts,
    ...Array.from(recorded.values(), ({ edges }) => edges),
    ...[received, recorded, destinations, physicalTables].flatMap((tables) =>
      Array.from<{ table: Table<any> }, Table<any>>(tables.values(), ({ table }) => table),
    ),
    ...installed.values(),
  );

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

  const load = Effect.fnUntraced(function* (read: Reads) {
    const { position, sequence } = (yield* read.get(clock, "")) ?? { position: 0, sequence: 0 };
    const requests: LogicalCall.Dependency[] = [];

    for (const { edges } of recorded.values()) {
      requests.push(...(yield* read.query(from(edges).select((edge) => edge))));
    }

    const history: History = {
      logicalCalls: new Map(),
      physicalCalls: new Map(),
      dependencies: Map.groupBy(requests.toSorted(inOrder), (edge) => edge.parentLogicalCallId),
      deliveries: new Map(),
      position,
      sequence,
    };

    for (const { all } of recorded.values()) {
      const calls = yield* read.query(all);

      for (const call of calls.toSorted(inOrder)) {
        history.logicalCalls.set(call.logicalCallId, call);
      }
    }

    for (const { all } of physicalTables.values()) {
      const calls = yield* read.query(all);

      for (const call of calls.toSorted((a, b) => a.authorizedAt - b.authorizedAt)) {
        history.physicalCalls.set(call.physicalCallId, call);
      }
    }

    for (const { id, all } of destinations.values()) {
      const rows = yield* read.query(all);
      history.deliveries.set(id, rows.toSorted(inOrder));
    }

    return history;
  });

  const events = Effect.fnUntraced(function* (read: Reads, inbox: string) {
    const rows = yield* read.query(received.get(inbox)!.all);

    return rows
      .toSorted((a, b) => a.since - b.since || a.index - b.index)
      .map(({ event }) => event);
  });

  // The queued calls that nothing needs. They don't start, and no insert waits for them.
  const idle = Effect.fnUntraced(function* (history: History) {
    const queued = new Map<string, string>();

    for (const { logicalCallId, memoKey, status } of history.logicalCalls.values()) {
      if (Status.guards.Queued(status)) {
        queued.set(memoKey, logicalCallId);
      }
    }

    if (queued.size) {
      for (const view of needs) {
        for (const { key } of yield* db.rows(view)) {
          queued.delete(key);
        }
      }
    }

    const ids = new Set(queued.values());

    for (const waiting of awaited) {
      for (const id of waiting) {
        ids.delete(id);
      }
    }

    for (const [parent, requests] of history.dependencies) {
      if (!LogicalCall.settled(history.logicalCalls.get(parent)!)) {
        for (const { childLogicalCallId } of requests) {
          ids.delete(childLogicalCallId);
        }
      }
    }

    return ids;
  }, PipelineEngine.EngineError.refail);

  const copyHistory = (source: History): History => ({
    ...source,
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
      history.sequence = Math.max(history.sequence, call.sequence + 1);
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

      let call: LogicalCall.LogicalCall = previous ?? {
        functionId,
        sequence: history.sequence++,
        input,
        memoKey: key,
        since,
        logicalCallId: SecureRandom.uuidV4Unsafe(),
        attempt: 0,
        status: LogicalCall.queued,
      };

      // Otherwise keep the same object, so the step writes only what it changed.
      if (!copies && since !== undefined && (call.since === undefined || since < call.since)) {
        call = { ...call, since };
      }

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
              : history.deliveries.get(outbox.id)!.map(Outbox.row),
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

      if (received.has(source)) {
        const rows = yield* events(db, source);
        sources.set(source, rows);
      }
    }

    const steps = [...ancestors.map((item) => item.query), query];

    const waiting = new Set<string>();

    const evaluateStep = Effect.fnUntraced(function* (target: Query<Fields>) {
      const history = yield* load(db);
      const known = new Set(history.logicalCalls.keys());
      const pass = yield* evaluation(false, undefined, history);
      const rows = yield* pass.resolve(target, sources);

      waiting.clear();

      for (const id of pass.queued.keys()) {
        waiting.add(id);
      }

      const fresh = [...pass.queued.values()].filter((call) => !known.has(call.logicalCallId));

      if (fresh.length) {
        yield* publish(Effect.flatMap(previous, (before) => advance({ before, updates: fresh })));
      } else if (waiting.size) {
        // One of these may have been idle until now.
        yield* schedule(history);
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

    awaited.add(waiting);

    return yield* run.pipe(
      Effect.ensuring(Effect.sync(() => awaited.delete(waiting))),
      Effect.forkIn(engine.scope),
    );
  });

  type Write = { outbox: string; delivery: Delivery };

  // What each outbox last compared its changes with. Read it before the
  // transaction writes, since a view shows the writes made so far.
  const previous = Effect.gen(function* () {
    const tx = yield* Transaction;
    const rows = new Map<string, readonly unknown[]>();

    for (const { id, query } of destinations.values()) {
      const current = yield* tx.rows(results.get(query)!);
      rows.set(id, current);
    }

    return rows;
  });

  // Applies one transition with everything that follows from it: new demand
  // and deliveries. Returns the history for `follow`.
  const advance = Effect.fnUntraced(function* ({
    before,
    updates = [],
    physicalCall,
    writes = [],
    input,
  }: {
    before: Map<string, readonly unknown[]>;
    updates?: readonly LogicalCall.LogicalCall[];
    physicalCall?: PhysicalCall.PhysicalCall;
    writes?: readonly Write[];
    input?: { receipt: typeof Receipt.Type; events: readonly unknown[] };
  }) {
    const tx = yield* Transaction;

    const history = yield* load(tx);

    const stored = copyHistory(history);

    if (input) {
      const inbox = received.get(input.receipt.inbox);

      if (!inbox) {
        return yield* error(`Unknown inbox: ${input.receipt.inbox}`);
      }

      yield* Effect.try({ try: () => encode(input.events), catch: error });
      yield* tx.put(receipts, input.receipt);
      const { since } = input.receipt;

      for (const [index, event] of input.events.entries()) {
        yield* tx.put(inbox.table, { since, index, event });
      }

      history.position = since;
    }

    const sources = new Map<string, readonly unknown[]>();

    for (const source of received.keys()) {
      const rows = yield* events(tx, source);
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

    // Writes what this step has changed so far, so views can show it.
    const flush = Effect.gen(function* () {
      for (const [id, call] of history.logicalCalls) {
        if (stored.logicalCalls.get(id) !== call) {
          yield* tx.put(recorded.get(call.functionId)!.table, call);
          stored.logicalCalls.set(id, call);
        }
      }

      for (const { id, table } of destinations.values()) {
        const rows = history.deliveries.get(id)!;
        const unchanged = new Set(stored.deliveries.get(id));

        for (const delivery of rows) {
          if (!unchanged.has(delivery)) {
            yield* tx.put(table, delivery);
          }
        }

        stored.deliveries.set(id, rows);
      }

      for (const [parent, requests] of history.dependencies) {
        const { edges } = recorded.get(history.logicalCalls.get(parent)!.functionId)!;

        for (const edge of requests.slice(stored.dependencies.get(parent)?.length ?? 0)) {
          yield* tx.put(edges, edge);
        }

        stored.dependencies.set(parent, requests);
      }
    });

    for (const at of [...positions].sort((a, b) => (a ?? Infinity) - (b ?? Infinity))) {
      // When a later input got here first, compare demand on both sides
      // of this transition. The comparison is local to this snapshot.
      const prior =
        at !== undefined && at < history.position && !input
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

        // Finds the calls the query needs. Storage computes its rows.
        yield* pass.resolve(item.query, current, existing);
        yield* flush;
        const rows = yield* tx.rows(results.get(item.query)!);

        if (pipeline.views.includes(item)) {
          current.set(item.id, rows);
          continue;
        }

        const last = before.get(item.id)!;
        before.set(item.id, rows);

        const changes = yield* Effect.try({
          try: () => difference(rows, last),
          catch: error,
        });

        if (changes.length) {
          history.deliveries.set(item.id, [
            ...history.deliveries.get(item.id)!,
            {
              deliveryId: SecureRandom.uuidV4Unsafe(),
              sequence: history.sequence++,
              attempt: 0,
              since: at,
              changes,
              status: DeliveryStatus.cases.Queued.make({}),
            },
          ]);
        }
      }
    }

    yield* flush;

    const { position, sequence } = history;

    if (position !== stored.position || sequence !== stored.sequence) {
      yield* tx.put(clock, { position, sequence });
    }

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
    db.transaction(step).pipe(Effect.flatMap((history) => follow(history)));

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

  const isRunning = (call: PhysicalCall.PhysicalCall): call is PhysicalCall.Running =>
    call.status === "running";

  const running = Effect.gen(function* () {
    const calls: PhysicalCall.PhysicalCall[] = [];

    for (const table of physicalTables.values()) {
      calls.push(...(yield* db.query(table.running)));
    }

    return calls.filter(isRunning);
  });

  const registration = {
    running,
    // The physical call, if it still runs.
    find: Effect.fnUntraced(function* (physicalCallId: string) {
      for (const { table } of physicalTables.values()) {
        const call = yield* db.get(table, physicalCallId);

        if (call) {
          return isRunning(call) ? call : undefined;
        }
      }

      return undefined;
    }),
    // The IDs of the given attempts that can still start.
    eligible: Effect.fnUntraced(function* (id: string, calls: readonly LogicalCall.Attempt[]) {
      const history = yield* load(db);
      const skipped = yield* idle(history);

      return new Set(
        calls
          .filter((call) => !skipped.has(call.logicalCallId))
          .filter((call) => next(id, call.logicalCallId, history)?.attempt === call.attempt)
          .map((call) => call.logicalCallId),
      );
    }),
    start: Effect.fnUntraced(function* (physicalCall: PhysicalCall.Running) {
      const tx = yield* Transaction;
      const before = yield* previous;
      const id = physicalCall.functionId;
      yield* tx.put(physicalTables.get(id)!.table, physicalCall);
      const outbox = destinations.get(id);

      if (outbox) {
        const row = yield* tx.get(outbox.table, physicalCall.calls[0].logicalCallId);
        const delivery = LogicalCall.start(row!);
        return yield* advance({ before, physicalCall, writes: [{ outbox: id, delivery }] });
      }

      const { table } = recorded.get(id)!;

      const updates = yield* Effect.forEach(
        physicalCall.calls,
        ({ logicalCallId }) =>
          Effect.map(tx.get(table, logicalCallId), (call) => LogicalCall.start(call!)),
        { concurrency: 1 },
      );

      return yield* advance({ before, physicalCall, updates });
    }),
    settle: Effect.fnUntraced(function* (
      running: PhysicalCall.Running,
      outcome: PhysicalCall.Outcome,
      at: number,
    ) {
      const tx = yield* Transaction;
      const before = yield* previous;
      const id = running.functionId;
      const budget = retry(id).maxAttempts;
      const rejected = PhysicalCall.Outcome.$is("Rejected")(outcome);
      const outbox = destinations.get(id);

      const finished = PhysicalCall.finish(
        running,
        outbox ? Outbox.diagnostic(outcome) : outcome,
        at,
      );

      const physicalCall = yield* tx.put(physicalTables.get(id)!.table, finished);

      if (outbox) {
        const [{ logicalCallId, reply }] = physicalCall.calls;
        const row = (yield* tx.get(outbox.table, logicalCallId))!;

        const delivery = rejected
          ? LogicalCall.reject(row)
          : LogicalCall.settle(row, reply, budget);

        return yield* advance({ before, physicalCall, writes: [{ outbox: id, delivery }] });
      }

      const { table } = recorded.get(id)!;

      const updates = yield* Effect.forEach(
        physicalCall.calls,
        ({ logicalCallId, reply }) =>
          Effect.map(tx.get(table, logicalCallId), (call) =>
            rejected ? LogicalCall.reject(call!) : LogicalCall.settle(call!, reply, budget),
          ),
        { concurrency: 1 },
      );

      return yield* advance({ before, physicalCall, updates });
    }),
    follow,
    block: (ids: readonly string[], cause: Cause.Cause<PipelineEngine.EngineError>) =>
      Effect.map(load(db), (history) => block(ids, cause, history)),
  };

  const schedule = Effect.fnUntraced(function* (history: History) {
    const skipped = yield* idle(history);

    const fresh = history.logicalCalls
      .values()
      .filter((call) => !LogicalCall.settled(call) && !skipped.has(call.logicalCallId));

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
  const reopened = yield* load(db);
  const leased = yield* engine.leased;
  const waiting = new Set<string>();
  const interrupted: PhysicalCall.Running[] = [];

  for (const call of yield* running) {
    if (leased.has(call.physicalCallId)) {
      for (const member of call.calls) {
        waiting.add(member.logicalCallId);
      }
    } else {
      interrupted.push(call);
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
        const before = yield* previous;

        for (const call of interrupted) {
          const { table } = physicalTables.get(call.functionId)!;
          yield* tx.put(table, { ...call, status: "indeterminate" });
        }

        return yield* advance({ before, updates, writes });
      }),
    );
  } else {
    yield* follow(reopened);
  }

  // Whether calls or deliveries from the inputs through `position` remain.
  // The writer lock keeps a step from landing between these reads.
  const unfinished = Effect.fnUntraced(function* (position: number) {
    const history = yield* load(db);
    const skipped = yield* idle(history);
    let pending = false;

    for (const call of history.logicalCalls.values()) {
      if (
        call.since === undefined ||
        call.since > position ||
        LogicalCall.settled(call) ||
        skipped.has(call.logicalCallId)
      ) {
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
    let accepted = yield* db.get(receipts, encode([inbox, id]));

    if (!accepted) {
      // A receipt fences an input prefix. Descendants inherit the position of
      // the work that unlocked them, even when newer inputs have arrived.
      const { position } = (yield* db.get(clock, "")) ?? { position: 0 };

      const receipt = { inbox, batch: id, id: SecureRandom.uuidV4Unsafe(), since: position + 1 };

      yield* publish(
        Effect.flatMap(previous, (before) => advance({ before, input: { receipt, events } })),
      );

      accepted = receipt;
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
