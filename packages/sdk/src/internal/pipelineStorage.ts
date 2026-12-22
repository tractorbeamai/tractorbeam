import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { Status as DeliveryStatus, Undeliverable } from "../Outbox.ts";
import {
  type Answers,
  type DatabaseError,
  type Source,
  table,
  Transaction,
  type Database,
  type Table,
  type View,
  type ViewError,
} from "./database.ts";
import { demand as demandOf } from "./demand.ts";
import { difference, inputs, calledFunctions } from "./evaluate.ts";
import * as Fn from "./fn.ts";
import * as LogicalCall from "./logicalCall.ts";
import { Status } from "./logicalCall.ts";
import * as Outbox from "./outbox.ts";
import type { Delivery } from "./outbox.ts";
import * as PhysicalCall from "./physicalCall.ts";
import type * as Pipeline from "./pipeline.ts";
import { EngineError } from "./pipelineEngine.ts";
import { eq, expression, from, lte, Plan, type Fields, type Query } from "./query.ts";
import * as Replay from "./replay.ts";
import { encode } from "./value.ts";

type History = LogicalCall.History & {
  deliveries: Map<string, readonly Delivery[]>;
  // The latest input's position and the next sequence number.
  position: number;
  sequence: number;
};

// Calls that must not run again until a restart, and why.
export type Rejection = { ids: readonly string[]; cause: Cause.Cause<EngineError> };

type Reads = Pick<Database["Service"], "get" | "query">;
// Writes that land together with a call's own.
type Alongside = Effect.Effect<void, DatabaseError | Schema.SchemaError, Transaction>;

const error = (cause: unknown) => EngineError.make({ cause });

const Receipt = Schema.Struct({
  inbox: Schema.String,
  batch: Schema.String,
  id: Schema.String,
  since: Schema.Int,
});

// One use of a function by a query.
type Use = { readonly functionId: string; readonly key: string; readonly input: unknown };

// The uses that `next` has beyond the copies of the same key in `last`.
function added(next: readonly Use[], last: readonly Use[]) {
  const copies = new Map<string, number>();

  for (const { key } of last) {
    copies.set(key, (copies.get(key) ?? 0) + 1);
  }

  return next.filter(({ key }) => {
    const left = copies.get(key) ?? 0;
    copies.set(key, left - 1);
    return left <= 0;
  });
}

const byMemoKey = (history: LogicalCall.History) =>
  new Map(Array.from(history.logicalCalls.values(), (call) => [call.memoKey, call]));

// Bad data fails with EngineError, and an unavailable database with DatabaseError.
const dataErrors = Effect.mapError(
  (e: EngineError | DatabaseError | ViewError | Schema.SchemaError) => {
    if (Predicate.isTagged(e, "ViewError")) {
      return error(e.cause);
    }

    return Predicate.isTagged(e, "SchemaError") ? error(e) : e;
  },
);

const inOrder = (a: { sequence: number }, b: { sequence: number }) => a.sequence - b.sequence;

// Keeps a "/" inside a name from reading as a separator.
const escape = (part: string) => part.replaceAll("%", "%25").replaceAll("/", "%2F");

const planId = ({ [Plan]: { from, steps, select } }: Query<Fields>) =>
  encode([from, steps, select]);

/**
 * Everything one pipeline has recorded, in the engine's terms. Each write lands
 * whole, with the calls, view versions and deliveries that follow from it.
 */
export const make = Effect.fnUntraced(function* (
  pipeline: Pipeline.LogicalPlan,
  db: Database["Service"],
  retry: (id: string) => NonNullable<Fn.ExecutionOptions["retry"]>,
) {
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

      // Queries see only the event's own fields.
      const event = Rec.map((schema as Schema.Struct<Fields>).fields, (field, key) =>
        expression(events.id, field, { path: ["event", key] }),
      );

      return [
        id,
        {
          table: events,
          all: from(events).select(() => event),
          through: (position: number) =>
            from(events)
              .where((row) => lte(row.since, position))
              .select(() => event),
        },
      ];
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

  // Plan once per registration, including views with no downstream consumer.
  const plans = [...pipeline.views, ...pipeline.outboxes];

  // What each name in a query refers to in storage.
  const sources = new Map<string, Source>();

  for (const [id, { all }] of received) {
    sources.set(id, all);
  }

  for (const fn of pipeline.functions) {
    const { table, edges } = recorded.get(fn.id)!;
    sources.set(fn.logicalCalls.id, LogicalCall.visible(table));
    sources.set(fn.dependencies.id, LogicalCall.visibleDependencies(edges));
    sources.set(fn.physicalCalls.id, PhysicalCall.visible(physicalTables.get(fn.id)!.table));
  }

  for (const outbox of destinations.values()) {
    sources.set(outbox.deliveries.id, Outbox.visible(outbox.table));

    sources.set(
      outbox.physicalCalls.id,
      PhysicalCall.visible(physicalTables.get(outbox.id)!.table),
    );
  }

  const answers = new Map(
    pipeline.functions.map((fn): [string, Answers] => [
      fn.id,
      {
        key: Fn.keyParts(fn),
        recorded: from(recorded.get(fn.id)!.table)
          .where((call) => eq(call.status._tag, "Succeeded"))
          .select((call) => ({ key: call.memoKey, value: call.status.value })),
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

  const functions = new Map(pipeline.functions.map((f) => [f.id, f]));

  // One view for each call in a query, with a row for each use of it.
  const usesOf = (query: Query<Fields>, sources: ReadonlyMap<string, Source>) =>
    demandOf(query[Plan]).map(({ functionId, level, uses }) => {
      const { input } = functions.get(functionId)!;
      const schema = Schema.Struct({ key: Schema.String, input: Schema.toType(input) });
      const plan = { schema, [Plan]: uses };
      const id = name("demand", planId(plan));
      const view: View<Omit<Use, "functionId">> = { id, schema, query: plan, sources, answers };
      return { functionId, level, view };
    });

  const demands = new Map(
    plans.map(({ query }) => [
      query,
      usesOf(query, sources).map(({ functionId, view }) => {
        const shared = (installed.get(view.id) as typeof view | undefined) ?? view;
        installed.set(view.id, shared);
        return { functionId, view: shared };
      }),
    ]),
  );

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

  const load = Effect.fnUntraced(function* (read: Reads) {
    const { position, sequence } = (yield* read.get(clock, "")) ?? { position: 0, sequence: 0 };
    const requests: LogicalCall.Dependency[] = [];

    for (const { edges } of recorded.values()) {
      requests.push(...(yield* read.query(from(edges).select((edge) => edge))));
    }

    const history: History = {
      logicalCalls: new Map(),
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

    for (const { id, all } of destinations.values()) {
      const rows = yield* read.query(all);
      history.deliveries.set(id, rows.toSorted(inOrder));
    }

    return history;
  });

  type Write = { outbox: string; delivery: Delivery };

  // A query's uses, including the writes of the current transaction.
  const uses = Effect.fnUntraced(function* (query: Query<Fields>) {
    const tx = yield* Transaction;
    const found: Use[] = [];

    for (const { functionId, view } of demands.get(query)!) {
      for (const use of yield* tx.rows(view)) {
        found.push({ functionId, ...use });
      }
    }

    return found;
  });

  // What each query used and each outbox held before a transition. Read it
  // before the transaction writes, since a view shows the writes made so far.
  const previous = Effect.gen(function* () {
    const tx = yield* Transaction;
    const used = new Map<Query<Fields>, readonly Use[]>();
    const rows = new Map<string, readonly unknown[]>();

    for (const { query } of queries) {
      const found = yield* uses(query);
      used.set(query, found);
    }

    for (const { id, query } of destinations.values()) {
      const current = yield* tx.rows(results.get(query)!);
      rows.set(id, current);
    }

    return { used, rows };
  });

  // Applies one transition with everything that follows from it: new calls
  // and deliveries. Returns the history after it.
  const advance = Effect.fnUntraced(function* ({
    before,
    updates = [],
    suspended,
    writes = [],
    input,
    requests = [],
  }: {
    before: Effect.Success<typeof previous>;
    updates?: readonly LogicalCall.LogicalCall[];
    // The replies that a physical call's members may be waiting on.
    suspended?: { physicalCallId: string; replies: ReadonlyMap<string, LogicalCall.Reply> };
    writes?: readonly Write[];
    input?: { receipt: typeof Receipt.Type; events: readonly unknown[] };
    // What a finite query uses. It has no input position.
    requests?: readonly Use[];
  }) {
    const tx = yield* Transaction;
    const history = yield* load(tx);
    const { position, sequence } = history;
    const calls = byMemoKey(history);

    const save = Effect.fnUntraced(function* (call: LogicalCall.LogicalCall) {
      const saved = yield* tx.put(recorded.get(call.functionId)!.table, call);
      history.logicalCalls.set(saved.logicalCallId, saved);
      calls.set(saved.memoKey, saved);
      return saved;
    });

    // Creates the call for a key on its first use. A later use from an earlier
    // input position moves unfinished work there, so that input waits for it.
    const need = Effect.fnUntraced(function* (
      { functionId, key, input }: Use,
      since: number | undefined,
    ) {
      const call = calls.get(key);

      if (!call) {
        return yield* save({
          functionId,
          sequence: history.sequence++,
          input,
          memoKey: key,
          since,
          logicalCallId: SecureRandom.uuidV4Unsafe(),
          attempt: 0,
          status: LogicalCall.queued,
        });
      }

      return LogicalCall.settled(call) || (call.since ?? Infinity) <= (since ?? Infinity)
        ? call
        : yield* save({ ...call, since });
    });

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

    // A worker can return calls from several input positions together.
    // Attribute each new use to the step that unlocked it, while
    // recording the entire physical call reply and its consequences once.
    const groups = Map.groupBy(updates, (call) => call.since);
    const deliveries = Map.groupBy(writes, ({ delivery }) => delivery.since);
    const positions = new Set([...groups.keys(), ...deliveries.keys()]);

    if (input) {
      positions.add(input.receipt.since);
    }

    if (requests.length) {
      positions.add(undefined);
    }

    for (const at of [...positions].sort((a, b) => (a ?? Infinity) - (b ?? Infinity))) {
      for (const { outbox, delivery } of deliveries.get(at) ?? []) {
        const saved = yield* tx.put(destinations.get(outbox)!.table, delivery);

        history.deliveries.set(
          outbox,
          history.deliveries
            .get(outbox)!
            .map((row) => (row.deliveryId === saved.deliveryId ? saved : row)),
        );
      }

      const group = yield* Effect.forEach(groups.get(at) ?? [], save, { concurrency: 1 });

      for (const parent of group) {
        if (suspended && Status.guards.Suspended(parent.status)) {
          const edges = yield* Replay.bind(
            parent,
            suspended.physicalCallId,
            suspended.replies.get(parent.logicalCallId),
            functions,
            history,
            Effect.fnUntraced(function* (functionId, input) {
              const schema = Schema.toType(functions.get(functionId)!.input);
              const key = yield* tx.memoKey(answers.get(functionId)!, input, schema);
              return yield* need({ functionId, key, input }, at);
            }),
          );

          for (const edge of edges) {
            yield* tx.put(recorded.get(parent.functionId)!.edges, edge);
          }
        }
      }

      // An indeterminate child settles its parents. A dispatch error only
      // blocks them until restart, preserving their suspended attempts.
      let changed: boolean;

      do {
        changed = false;

        for (const call of history.logicalCalls.values()) {
          const waiting = Status.guards.Suspended(call.status) || Status.guards.Queued(call.status);

          const children = history.dependencies.get(call.logicalCallId) ?? [];

          if (
            waiting &&
            children.some(({ childLogicalCallId }) =>
              Status.guards.Indeterminate(history.logicalCalls.get(childLogicalCallId)!.status),
            )
          ) {
            yield* save(LogicalCall.abandon(call));
            changed = true;
          }
        }
      } while (changed);

      if (at === undefined) {
        for (const use of requests) {
          yield* need(use, at);
        }
      }

      // Registration orders each query after the calls whose history it reads.
      for (const { id, query } of queries) {
        const used = yield* uses(query);

        for (const use of added(used, before.used.get(query)!)) {
          yield* need(use, at);
        }

        before.used.set(query, used);
        const outbox = destinations.get(id);

        if (!outbox) {
          continue;
        }

        const rows = yield* tx.rows(results.get(query)!);
        const last = before.rows.get(id)!;
        before.rows.set(id, rows);
        const changes = yield* Effect.try({ try: () => difference(rows, last), catch: error });

        if (changes.length) {
          const delivery: Delivery = {
            deliveryId: SecureRandom.uuidV4Unsafe(),
            sequence: history.sequence++,
            attempt: 0,
            since: at,
            changes,
            status: DeliveryStatus.cases.Queued.make({}),
          };

          const saved = yield* tx.put(outbox.table, delivery);
          history.deliveries.set(id, [...history.deliveries.get(id)!, saved]);
        }
      }
    }

    if (position !== history.position || sequence !== history.sequence) {
      yield* tx.put(clock, { position: history.position, sequence: history.sequence });
    }

    return history;
  });

  const commit = (step: ReturnType<typeof advance>) => db.transaction(step).pipe(dataErrors);

  const isRunning = (call: PhysicalCall.PhysicalCall): call is PhysicalCall.Running =>
    call.status === "running";

  const running = Effect.gen(function* () {
    const calls: PhysicalCall.PhysicalCall[] = [];

    for (const table of physicalTables.values()) {
      calls.push(...(yield* db.query(table.running)));
    }

    return calls.filter(isRunning);
  }).pipe(EngineError.refail);

  // The queued calls that nothing needs. They don't start, and no insert waits
  // for them. `awaited` names the calls that running finite queries wait for.
  const idle = Effect.fnUntraced(function* (history: History, awaited: ReadonlySet<string>) {
    const queued = new Map<string, string>();

    for (const { logicalCallId, memoKey, status } of history.logicalCalls.values()) {
      if (Status.guards.Queued(status) && !awaited.has(logicalCallId)) {
        queued.set(memoKey, logicalCallId);
      }
    }

    if (queued.size) {
      for (const { view } of [...demands.values()].flat()) {
        for (const { key } of yield* db.rows(view)) {
          queued.delete(key);
        }
      }
    }

    const ids = new Set(queued.values());

    for (const [parent, requests] of history.dependencies) {
      if (!LogicalCall.settled(history.logicalCalls.get(parent)!)) {
        for (const { childLogicalCallId } of requests) {
          ids.delete(childLogicalCallId);
        }
      }
    }

    return ids;
  });

  // The attempts that can start now or after their delay, by function or
  // outbox. An outbox has at most one, since it delivers in order.
  const ready = Effect.fnUntraced(function* (awaited: ReadonlySet<string>) {
    const history = yield* load(db);
    const skipped = yield* idle(history, awaited);
    const attempts = new Map<string, LogicalCall.Attempt[]>();

    for (const call of history.logicalCalls.values()) {
      const { functionId, logicalCallId } = call;
      const next = LogicalCall.next(call, retry(functionId), history);

      if (next && !skipped.has(logicalCallId)) {
        const attempt = yield* Replay.prepare(next, functions, history);
        attempts.set(functionId, [...(attempts.get(functionId) ?? []), attempt]);
      }
    }

    for (const [outbox, rows] of history.deliveries) {
      const head = rows.find(Outbox.unacknowledged);
      const attempt = head && LogicalCall.next(head, retry(outbox), history);

      if (attempt) {
        attempts.set(outbox, [attempt]);
      }
    }

    return attempts;
  }, EngineError.refail);

  // The calls and deliveries that the inputs through `position` still wait for,
  // and the exhausted delivery that will never let them finish, if there is one.
  const unfinished = Effect.fnUntraced(function* (position: number, awaited: ReadonlySet<string>) {
    const history = yield* load(db);
    const skipped = yield* idle(history, awaited);
    const within = ({ since }: { since: number | undefined }) => (since ?? Infinity) <= position;

    const calls = [...history.logicalCalls.values()].filter(
      (call) => within(call) && !LogicalCall.settled(call) && !skipped.has(call.logicalCallId),
    );

    // An outbox delivers in order, so a later delivery waits for the first.
    const heads = [...history.deliveries].flatMap(([outbox, rows]) => {
      const left = rows.filter(Outbox.unacknowledged);
      return left.some(within) ? [{ outbox, ...left[0]! }] : [];
    });

    const failed = heads.find(({ status }) => DeliveryStatus.guards.Failed(status));

    return {
      ids: [
        ...calls.map(({ logicalCallId }) => logicalCallId),
        ...heads.map(({ deliveryId }) => deliveryId),
      ],
      undeliverable:
        failed &&
        Undeliverable.make({
          outbox: failed.outbox,
          deliveryId: failed.deliveryId,
          attempts: failed.attempt,
        }),
    };
  }, EngineError.refail);

  // The unfinished calls that wait for these, directly or through others.
  const dependents = Effect.fnUntraced(function* (ids: readonly string[]) {
    const { logicalCalls, dependencies } = yield* load(db);
    const reached = new Set(ids);

    for (const id of reached) {
      for (const [parent, requests] of dependencies) {
        if (
          !LogicalCall.settled(logicalCalls.get(parent)!) &&
          requests.some((edge) => edge.childLogicalCallId === id)
        ) {
          reached.add(parent);
        }
      }
    }

    return [...reached.difference(new Set(ids))];
  }, EngineError.refail);

  // Starts reading a query over the inputs accepted so far. Each run of
  // `resume` goes as far as recorded answers allow. It returns the rows,
  // or the calls it needs first and whether it created any of them.
  const read = Effect.fnUntraced(function* (query: Query<Fields>) {
    const unknown = calledFunctions(query).find((id) => !functions.has(id));

    if (unknown !== undefined) {
      return yield* error(`Unknown function: ${unknown}`);
    }

    const { position } = (yield* db.get(clock, "")) ?? { position: 0 };
    const frozen = new Map<string, Source>();
    const needed = inputs(query);
    const steps = [query];

    const viewOf = (query: Query<Fields>): View<unknown> => ({
      id: name("query", planId(query)),
      schema: Schema.toType(query.schema),
      query,
      sources: frozen,
      answers,
    });

    for (const item of queries.toReversed()) {
      if (pipeline.views.includes(item) && needed.has(item.id)) {
        steps.unshift(item.query);
        frozen.set(item.id, viewOf(item.query));

        for (const source of inputs(item.query)) {
          needed.add(source);
        }
      }
    }

    for (const id of needed) {
      const source = sources.get(id);

      if (!source) {
        return yield* error(`Unknown input: ${id}`);
      }

      const inbox = received.get(id);

      if (inbox) {
        frozen.set(id, inbox.through(position));
      }
    }

    const resume = Effect.gen(function* () {
      for (;;) {
        const [step] = steps as [Query<Fields>, ...Query<Fields>[]];

        // Calls have no input position, so copy the history this step reads.
        for (const id of inputs(step)) {
          if (!frozen.has(id)) {
            const history = sources.get(id) as Query<Fields>;
            const copied = yield* db.query(history);
            frozen.set(id, { schema: Schema.toType(history.schema), copied });
          }
        }

        const history = yield* load(db);
        const calls = byMemoKey(history);
        const waiting = new Map<string, Use>();
        const levels = Map.groupBy(usesOf(step, frozen), ({ level }) => level);

        for (const [, level] of [...levels].sort(([a], [b]) => a - b)) {
          for (const { functionId, view } of level) {
            for (const use of yield* db.rows(view)) {
              const call = calls.get(use.key);

              if (!call || !LogicalCall.settled(call)) {
                waiting.set(use.key, { functionId, ...use });
              }
            }
          }

          if (waiting.size) {
            break;
          }
        }

        if (waiting.size) {
          const requests = [...waiting.values()].filter(({ key }) => !calls.has(key));
          const created = requests.length > 0;

          const latest = created
            ? yield* commit(Effect.flatMap(previous, (before) => advance({ before, requests })))
            : history;

          const needs = [...latest.logicalCalls.values()]
            .filter((call) => waiting.has(call.memoKey))
            .map((call) => call.logicalCallId);

          return { rows: [], needs, created };
        }

        if (steps.length === 1) {
          const rows = yield* db.rows(viewOf(step));
          return { rows, needs: [], created: false };
        }

        steps.shift();
      }
    }).pipe(dataErrors, EngineError.refail);

    return { resume };
  }, EngineError.refail);

  // Appends a batch, or returns the receipt of the one that used this ID first.
  const accept = Effect.fnUntraced(function* (
    inbox: string,
    id: string,
    events: readonly unknown[],
  ) {
    const accepted = yield* db.get(receipts, encode([inbox, id]));

    if (accepted) {
      return { receipt: accepted, created: false };
    }

    // A receipt fences an input prefix. Descendants inherit the position of
    // the work that unlocked them, even when newer inputs have arrived.
    const { position } = (yield* db.get(clock, "")) ?? { position: 0 };
    const receipt = { inbox, batch: id, id: SecureRandom.uuidV4Unsafe(), since: position + 1 };

    yield* commit(
      Effect.flatMap(previous, (before) => advance({ before, input: { receipt, events } })),
    );

    return { receipt, created: true };
  }, EngineError.refail);

  const recover = Effect.fnUntraced(function* (leased: ReadonlySet<string>) {
    // A restart loses the reply channel of every running call without a lease.
    const reopened = yield* load(db);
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

    if (!updates.length && !writes.length) {
      return;
    }

    yield* commit(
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
  }, EngineError.refail);

  const finish = (
    running: PhysicalCall.Running,
    outcome: PhysicalCall.Outcome,
    at: number,
    alongside: Alongside,
  ) =>
    commit(
      Effect.gen(function* () {
        yield* alongside;
        const tx = yield* Transaction;
        const before = yield* previous;
        const id = running.functionId;
        const budget = retry(id).maxAttempts;
        const rejected = PhysicalCall.Outcome.$is("Rejected")(outcome);
        const outbox = destinations.get(id);

        const acknowledged = outbox ? Outbox.diagnostic(outcome) : outcome;

        yield* tx.put(
          physicalTables.get(id)!.table,
          PhysicalCall.finish(running, acknowledged, at),
        );

        if (outbox) {
          const [{ logicalCallId }] = running.calls;
          const reply = PhysicalCall.replyAt(acknowledged, 0);
          const row = (yield* tx.get(outbox.table, logicalCallId))!;

          const delivery = rejected
            ? LogicalCall.reject(row)
            : LogicalCall.settle(row, reply, budget);

          return yield* advance({ before, writes: [{ outbox: id, delivery }] });
        }

        const { table } = recorded.get(id)!;

        const replies = new Map(
          running.calls.map(({ logicalCallId }, index) => [
            logicalCallId,
            PhysicalCall.replyAt(outcome, index),
          ]),
        );

        const updates = yield* Effect.forEach(
          replies,
          ([logicalCallId, reply]) =>
            Effect.map(tx.get(table, logicalCallId), (call) =>
              rejected ? LogicalCall.reject(call!) : LogicalCall.settle(call!, reply, budget),
            ),
          { concurrency: 1 },
        );

        const { physicalCallId } = running;
        return yield* advance({ before, suspended: { physicalCallId, replies }, updates });
      }),
    );

  return {
    ready,
    unfinished,
    dependents,
    running,
    read,
    accept,
    recover,
    // The physical call, if it still runs.
    find: Effect.fnUntraced(function* (physicalCallId: string) {
      for (const { table } of physicalTables.values()) {
        const call = yield* db.get(table, physicalCallId);

        if (call) {
          return isRunning(call) ? call : undefined;
        }
      }

      return undefined;
    }, EngineError.refail),
    start: (physicalCall: PhysicalCall.Running, alongside: Alongside) =>
      commit(
        Effect.gen(function* () {
          yield* alongside;
          const tx = yield* Transaction;
          const before = yield* previous;
          const id = physicalCall.functionId;
          yield* tx.put(physicalTables.get(id)!.table, physicalCall);
          const outbox = destinations.get(id);

          if (outbox) {
            const row = yield* tx.get(outbox.table, physicalCall.calls[0].logicalCallId);
            const delivery = LogicalCall.start(row!);
            return yield* advance({ before, writes: [{ outbox: id, delivery }] });
          }

          const { table } = recorded.get(id)!;

          const updates = yield* Effect.forEach(
            physicalCall.calls,
            ({ logicalCallId }) =>
              Effect.map(tx.get(table, logicalCallId), (call) => LogicalCall.start(call!)),
            { concurrency: 1 },
          );

          return yield* advance({ before, updates });
        }),
      ).pipe(EngineError.refail),
    // Returns the calls it rejected, if any. An answer can make a view fail,
    // such as by an overflow. Record the call as
    // rejected then, as for a malformed reply. An unavailable database says
    // nothing about the answer.
    settle: Effect.fnUntraced(function* (
      running: PhysicalCall.Running,
      outcome: PhysicalCall.Outcome,
      at: number,
      alongside: Alongside,
    ) {
      const ids = running.calls.map((call) => call.logicalCallId);

      const record = (outcome: PhysicalCall.Outcome) =>
        Effect.as(
          finish(running, outcome, at, alongside),
          PhysicalCall.Outcome.$is("Rejected")(outcome) ? { ids, cause: outcome.cause } : undefined,
        );

      return yield* record(outcome).pipe(
        Effect.catchTag("EngineError", (error) =>
          record(PhysicalCall.Outcome.Rejected({ cause: Cause.fail(error) })),
        ),
      );
    }, EngineError.refail),
    snapshot: (id: string) => {
      const view = views.get(id);
      return view
        ? db.snapshot(view).pipe(EngineError.refail)
        : Effect.fail(error(`Unknown view: ${id}`));
    },
    subscribe: (id: string, after: string) => {
      const view = views.get(id);
      return view
        ? db
            .subscribe(view, after)
            .pipe(Stream.mapError((e) => (Predicate.isTagged(e, "DatabaseError") ? error(e) : e)))
        : Stream.fail(error(`Unknown view: ${id}`));
    },
  };
});
