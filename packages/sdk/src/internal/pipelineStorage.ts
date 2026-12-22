import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Graph from "effect/Graph";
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
import { eq, expression, from, lte, or, Plan, type Fields, type Query } from "./query.ts";
import * as Replay from "./replay.ts";
import { encode } from "./value.ts";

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

  // The latest input's position and the next sequence number.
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
        key: (call) => call.memoKey,
      });

      // The requests this function's calls made.
      const edges = table(name("dependencies", fn.id), LogicalCall.Dependency, {
        key: ({ parentLogicalCallId, sequence }) => encode([parentLogicalCallId, sequence]),
      });

      const unsettled = from(calls)
        .where(({ status }) =>
          or(
            eq(status._tag, "Queued"),
            eq(status._tag, "Running"),
            eq(status._tag, "Retrying"),
            eq(status._tag, "Suspended"),
          ),
        )
        .select((call) => call);

      return [
        fn.id,
        {
          table: calls,
          edges,
          unsettled,
          requests: from(edges)
            .semiJoin(unsettled, (edge, call) => eq(edge.parentLogicalCallId, call.logicalCallId))
            .select((edge) => edge),
          indeterminate: from(calls)
            .where((call) => eq(call.status._tag, "Indeterminate"))
            .select((call) => ({ id: call.logicalCallId })),
          withId: (id: string) =>
            from(calls)
              .where((call) => eq(call.logicalCallId, id))
              .select((call) => call),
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
          unacknowledged: from(deliveries)
            .where(({ status }) =>
              or(
                eq(status._tag, "Queued"),
                eq(status._tag, "Running"),
                eq(status._tag, "Retrying"),
                eq(status._tag, "Failed"),
              ),
            )
            .select((delivery) => delivery),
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

  // The views and outboxes that each name in a query depends on. A function's
  // history depends on everything that calls the function.
  const producers = new Map<string, readonly (typeof plans)[number][]>(
    pipeline.inboxes.map(({ id }) => [id, []]),
  );

  for (const view of pipeline.views) {
    producers.set(view.id, [view]);
  }

  for (const outbox of pipeline.outboxes) {
    producers.set(outbox.deliveries.id, [outbox]);
    producers.set(outbox.physicalCalls.id, [outbox]);
  }

  for (const fn of pipeline.functions) {
    const callers = plans.filter(({ query }) => calledFunctions(query).includes(fn.id));

    for (const { id } of [fn.logicalCalls, fn.physicalCalls, fn.dependencies]) {
      producers.set(id, callers);
    }
  }

  const missing = plans.flatMap(({ query }) => [...inputs(query)]).find((id) => !producers.has(id));

  if (missing !== undefined) {
    return yield* error(`Unknown input: ${missing}`);
  }

  const order = Graph.directed<(typeof plans)[number], undefined>((graph) => {
    const nodes = new Map(plans.map((plan) => [plan, Graph.addNode(graph, plan)]));

    for (const [plan, node] of nodes) {
      for (const id of inputs(plan.query)) {
        for (const producer of producers.get(id)!) {
          Graph.addEdge(graph, nodes.get(producer)!, node, undefined);
        }
      }
    }
  });

  if (!Graph.isAcyclic(order)) {
    return yield* error("Cyclic view or execution dependency");
  }

  // Each query after the ones it reads.
  const queries = [...order.pipe(Graph.topo(), Graph.values)];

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

  // The calls without an outcome, and what they have requested. A request's child
  // can belong to another function, so callers match the two here.
  const unsettled = Effect.fnUntraced(function* (read: Reads) {
    const calls: LogicalCall.LogicalCall[] = [];
    const requests: LogicalCall.Dependency[] = [];

    for (const queries of recorded.values()) {
      calls.push(...(yield* read.query(queries.unsettled)));
      requests.push(...(yield* read.query(queries.requests)));
    }

    return {
      calls: new Map(calls.toSorted(inOrder).map((call) => [call.logicalCallId, call])),
      requests: Map.groupBy(requests.toSorted(inOrder), (edge) => edge.parentLogicalCallId),
    } satisfies LogicalCall.Unsettled;
  });

  // Each outbox's deliveries without an acknowledgement, in order.
  const unacknowledged = Effect.gen(function* () {
    const found = new Map<string, readonly Delivery[]>();

    for (const { id, unacknowledged } of destinations.values()) {
      const rows = yield* db.query(unacknowledged);
      found.set(id, rows.toSorted(inOrder));
    }

    return found;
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
  // and deliveries.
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
    const last = (yield* tx.get(clock, "")) ?? { position: 0, sequence: 0 };
    let { sequence } = last;

    const save = (call: LogicalCall.LogicalCall) =>
      tx.put(recorded.get(call.functionId)!.table, call);

    // A worker can return calls from several input positions together.
    // Attribute each new use to the step that unlocked it, while
    // recording the entire physical call reply and its consequences once.
    const unapplied = new Map(updates.map((call) => [call.memoKey, call]));

    // Creates the call for a key on its first use. A later use from an earlier
    // input position moves unfinished work there, so that input waits for it.
    // If this transition also updates the call, the update moves with it.
    const need = Effect.fnUntraced(function* (
      { functionId, key, input }: Use,
      since: number | undefined,
    ) {
      const call = yield* tx.get(recorded.get(functionId)!.table, key);

      if (!call) {
        return yield* save({
          functionId,
          sequence: sequence++,
          input,
          memoKey: key,
          since,
          logicalCallId: SecureRandom.uuidV4Unsafe(),
          attempt: 0,
          status: LogicalCall.queued,
        });
      }

      if (LogicalCall.settled(call) || (call.since ?? Infinity) <= (since ?? Infinity)) {
        return call;
      }

      const update = unapplied.get(key);

      if (update) {
        unapplied.set(key, { ...update, since });
        positions.add(since);
      }

      return yield* save({ ...call, since });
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
    }

    const deliveries = Map.groupBy(writes, ({ delivery }) => delivery.since);
    const positions = new Set([...updates.map(({ since }) => since), ...deliveries.keys()]);

    if (input) {
      positions.add(input.receipt.since);
    }

    if (requests.length) {
      positions.add(undefined);
    }

    while (positions.size) {
      const [at] = [...positions].sort((a, b) => (a ?? Infinity) - (b ?? Infinity));
      positions.delete(at);

      for (const { outbox, delivery } of deliveries.get(at) ?? []) {
        yield* tx.put(destinations.get(outbox)!.table, delivery);
      }

      const group = [...unapplied.values()].filter(({ since }) => since === at);

      for (const call of group) {
        unapplied.delete(call.memoKey);
      }

      const saved = yield* Effect.forEach(group, save, { concurrency: 1 });

      for (const parent of saved) {
        if (suspended && Status.guards.Suspended(parent.status)) {
          const { requests } = yield* unsettled(tx);

          const edges = yield* Replay.bind(
            parent,
            suspended.physicalCallId,
            suspended.replies.get(parent.logicalCallId),
            functions,
            requests,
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
      for (;;) {
        const { calls, requests } = yield* unsettled(tx);
        const lost = new Set<string>();

        for (const { indeterminate } of recorded.values()) {
          for (const { id } of yield* tx.query(indeterminate)) {
            lost.add(id);
          }
        }

        const parents = [...calls.values()].filter(
          ({ logicalCallId, status }) =>
            (Status.guards.Suspended(status) || Status.guards.Queued(status)) &&
            requests.get(logicalCallId)?.some((edge) => lost.has(edge.childLogicalCallId)),
        );

        if (!parents.length) {
          break;
        }

        for (const parent of parents) {
          yield* save(LogicalCall.abandon(parent));
        }
      }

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
        const changes = difference(rows, last);

        if (changes.length) {
          const delivery: Delivery = {
            deliveryId: SecureRandom.uuidV4Unsafe(),
            sequence: sequence++,
            attempt: 0,
            since: at,
            changes,
            status: DeliveryStatus.cases.Queued.make({}),
          };

          yield* tx.put(outbox.table, delivery);
        }
      }
    }

    yield* tx.put(clock, { position: input?.receipt.since ?? last.position, sequence });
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

  // The unsettled calls, without the queued ones that nothing needs. Those don't
  // start, and no insert waits for them. `awaited` names the calls that running
  // finite queries wait for.
  const needed = Effect.fnUntraced(function* (awaited: ReadonlySet<string>) {
    const { calls, requests } = yield* unsettled(db);
    const ids = new Set(awaited);
    const keys = new Set<string>();

    for (const { childLogicalCallId } of [...requests.values()].flat()) {
      ids.add(childLogicalCallId);
    }

    for (const { view } of [...demands.values()].flat()) {
      for (const { key } of yield* db.rows(view)) {
        keys.add(key);
      }
    }

    const found = [...calls].filter(
      ([id, { memoKey, status }]) =>
        !Status.guards.Queued(status) || ids.has(id) || keys.has(memoKey),
    );

    return { calls: new Map(found), requests };
  });

  // The attempts that can start now or after their delay, by function or
  // outbox. An outbox has at most one, since it delivers in order.
  const ready = Effect.fnUntraced(function* (awaited: ReadonlySet<string>) {
    const work = yield* needed(awaited);
    const attempts = new Map<string, LogicalCall.Attempt[]>();

    const child = ({ request, childLogicalCallId }: LogicalCall.Dependency) =>
      Effect.map(
        db.query(recorded.get(request.functionId)!.withId(childLogicalCallId)),
        ([call]) => call!,
      );

    for (const call of work.calls.values()) {
      const { functionId, logicalCallId } = call;
      const next = LogicalCall.next(call, retry(functionId), work);

      if (next) {
        const requests = work.requests.get(logicalCallId) ?? [];
        const attempt = yield* Replay.prepare(next, functions, requests, child);
        attempts.set(functionId, [...(attempts.get(functionId) ?? []), attempt]);
      }
    }

    for (const [outbox, [head]] of yield* unacknowledged) {
      const attempt = head && LogicalCall.next(head, retry(outbox), work);

      if (attempt) {
        attempts.set(outbox, [attempt]);
      }
    }

    return attempts;
  }, EngineError.refail);

  // The calls and deliveries that the inputs through `position` still wait for,
  // and the exhausted delivery that will never let them finish, if there is one.
  const unfinished = Effect.fnUntraced(function* (position: number, awaited: ReadonlySet<string>) {
    const { calls } = yield* needed(awaited);
    const within = ({ since }: { since: number | undefined }) => (since ?? Infinity) <= position;

    // An outbox delivers in order, so a later delivery waits for the first.
    const heads = [...(yield* unacknowledged)].flatMap(([outbox, rows]) =>
      rows.some(within) ? [{ outbox, ...rows[0]! }] : [],
    );

    const failed = heads.find(({ status }) => DeliveryStatus.guards.Failed(status));

    return {
      ids: [
        ...[...calls.values()].filter(within).map(({ logicalCallId }) => logicalCallId),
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
    const { requests } = yield* unsettled(db);
    const reached = new Set(ids);

    for (const id of reached) {
      for (const [parent, edges] of requests) {
        if (edges.some((edge) => edge.childLogicalCallId === id)) {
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

        const waiting = new Map<string, Use>();
        const missing: Use[] = [];
        const levels = Map.groupBy(usesOf(step, frozen), ({ level }) => level);

        for (const [, level] of [...levels].sort(([a], [b]) => a - b)) {
          for (const { functionId, view } of level) {
            for (const use of yield* db.rows(view)) {
              const call = yield* db.get(recorded.get(functionId)!.table, use.key);

              if (!call) {
                missing.push({ functionId, ...use });
              }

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
          if (missing.length) {
            yield* commit(
              Effect.flatMap(previous, (before) => advance({ before, requests: missing })),
            );
          }

          const needs: string[] = [];

          for (const { functionId, key } of waiting.values()) {
            const call = yield* db.get(recorded.get(functionId)!.table, key);
            needs.push(call!.logicalCallId);
          }

          return { rows: [], needs, created: missing.length > 0 };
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
    const { calls } = yield* unsettled(db);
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

    const updates = [...calls.values()]
      .filter((call) => !waiting.has(call.logicalCallId))
      .map((call) => LogicalCall.recover(call, retry(call.functionId).maxAttempts));

    const writes = [...(yield* unacknowledged)].flatMap(([outbox, rows]) =>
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

        const { calls } = yield* unsettled(tx);

        const replies = new Map(
          running.calls.map(({ logicalCallId }, index) => [
            logicalCallId,
            PhysicalCall.replyAt(outcome, index),
          ]),
        );

        const updates = Array.from(replies, ([logicalCallId, reply]) => {
          const call = calls.get(logicalCallId)!;
          return rejected ? LogicalCall.reject(call) : LogicalCall.settle(call, reply, budget);
        });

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

          const { calls } = yield* unsettled(tx);

          const updates = physicalCall.calls.map(({ logicalCallId }) =>
            LogicalCall.start(calls.get(logicalCallId)!),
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
