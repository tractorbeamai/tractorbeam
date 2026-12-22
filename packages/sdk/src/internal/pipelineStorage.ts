import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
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
  over,
  type Table,
  type Use,
  view,
  type ViewError,
} from "./database.ts";
import * as Fn from "./fn.ts";
import * as LogicalCall from "./logicalCall.ts";
import { Status } from "./logicalCall.ts";
import * as Outbox from "./outbox.ts";
import type { Delivery } from "./outbox.ts";
import * as PhysicalCall from "./physicalCall.ts";
import type * as Pipeline from "./pipeline.ts";
import { EngineError } from "./pipelineEngine.ts";
import {
  calledFunctions,
  eq,
  expression,
  from,
  inputs,
  lte,
  or,
  Plan,
  type Fields,
  type Query,
} from "./query.ts";
import * as Replay from "./replay.ts";
import type { Retry } from "./retry.ts";
import { encode } from "./value.ts";

type Reads = Pick<Database["Service"], "get" | "query">;

// Rows that land together with a call's own, such as its lease and charges.
export type Alongside = {
  readonly put?: readonly { readonly table: Table<any>; readonly row: unknown }[];
  readonly delete?: readonly { readonly table: Table<any>; readonly key: string }[];
};

export const land = Effect.fnUntraced(function* (rows: Alongside) {
  const tx = yield* Transaction;

  for (const { table, key } of rows.delete ?? []) {
    yield* tx.delete(table, key);
  }

  for (const { table, row } of rows.put ?? []) {
    yield* tx.put(table, row);
  }
});

const error = (cause: unknown) => EngineError.make({ cause });

const Receipt = Schema.Struct({
  inbox: Schema.String,
  batch: Schema.String,
  id: Schema.String,
  since: Schema.Int,
});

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

/**
 * Everything one pipeline has recorded, in the engine's terms. Each write lands
 * whole, with the calls, view versions and deliveries that follow from it.
 */
export const make = Effect.fnUntraced(function* (
  pipeline: Pipeline.LogicalPlan,
  db: Database["Service"],
  retry: (id: string) => Retry,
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
            eq(status._tag, "Stopped"),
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
          settled: from(calls)
            .where(({ status }) =>
              or(
                eq(status._tag, "Succeeded"),
                eq(status._tag, "Failed"),
                eq(status._tag, "Indeterminate"),
              ),
            )
            .select((call) => ({ key: call.memoKey })),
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
                eq(status._tag, "Stopped"),
                eq(status._tag, "Failed"),
                eq(status._tag, "Indeterminate"),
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
        input: Schema.toType(fn.input),
        settled: recorded.get(fn.id)!.settled,
        recorded: from(recorded.get(fn.id)!.table)
          .where((call) => eq(call.status._tag, "Succeeded"))
          .select((call) => ({ key: call.memoKey, value: call.status.value })),
      },
    ]),
  );

  // A name covers the query too, so a cursor can't resume a different one.
  const install = (kind: string, { id, query }: { id: string; query: Query<Fields> }) =>
    view(name(kind, id, encode(query[Plan])), query, { sources, answers });

  const functions = new Map(pipeline.functions.map((f) => [f.id, f]));
  const views = new Map(pipeline.views.map((item) => [item.id, install("view", item)]));

  for (const [id, view] of views) {
    sources.set(id, view);
  }

  // Every query to keep current, including views with no downstream consumer.
  const plans = [
    ...Array.from(views.values(), (view) => ({ view, outbox: undefined })),
    ...pipeline.outboxes.map((outbox) => ({ view: install("outbox", outbox), outbox: outbox.id })),
  ];

  // The views and outboxes that each name in a query depends on. A function's
  // history depends on everything that calls the function.
  const producers = new Map<string, readonly (typeof plans)[number][]>(
    pipeline.inboxes.map(({ id }) => [id, []]),
  );

  for (const [id, view] of views) {
    producers.set(
      id,
      plans.filter((plan) => plan.view === view),
    );
  }

  for (const { id, deliveries, physicalCalls } of pipeline.outboxes) {
    const writer = plans.filter((plan) => plan.outbox === id);
    producers.set(deliveries.id, writer);
    producers.set(physicalCalls.id, writer);
  }

  for (const fn of pipeline.functions) {
    const callers = plans.filter(({ view }) => calledFunctions(view.query).includes(fn.id));

    for (const { id } of [fn.logicalCalls, fn.physicalCalls, fn.dependencies]) {
      producers.set(id, callers);
    }
  }

  const missing = plans
    .flatMap(({ view }) => [...inputs(view.query)])
    .find((id) => !producers.has(id));

  if (missing !== undefined) {
    return yield* error(`Unknown input: ${missing}`);
  }

  const order = Graph.directed<(typeof plans)[number], undefined>((graph) => {
    const nodes = new Map(plans.map((plan) => [plan, Graph.addNode(graph, plan)]));

    for (const [plan, node] of nodes) {
      for (const id of inputs(plan.view.query)) {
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
    ...plans.map(({ view }) => view),
  );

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
  const unacknowledged = Effect.fnUntraced(function* (read: Reads) {
    const found = new Map<string, readonly Delivery[]>();

    for (const { id, unacknowledged } of destinations.values()) {
      const rows = yield* read.query(unacknowledged);
      found.set(id, rows.toSorted(inOrder));
    }

    return found;
  });

  // The live error behind each `Stopped` status. Reopening ends both.
  const stops = new Map<string, EngineError>();

  const holding =
    (ids: readonly string[], error: EngineError) =>
    <A, E>(step: Effect.Effect<A, E>) =>
      Effect.tap(step, () =>
        Effect.sync(() => {
          for (const id of ids) {
            stops.set(id, error);
          }
        }),
      );

  // Why these calls can't finish before the pipeline is reopened, if they can't.
  const stoppedBy = (calls: readonly LogicalCall.LogicalCall[]) =>
    calls.map(({ logicalCallId }) => stops.get(logicalCallId)).find((stop) => stop !== undefined);

  // The rows of every inbox that the inserts through a position added.
  const through = (position: number) =>
    new Map(Array.from(received, ([id, inbox]) => [id, inbox.through(position)]));

  type Write = { outbox: string; delivery: Delivery };

  // Applies one transition with everything that follows from it: new calls
  // and deliveries.
  const advance = Effect.fnUntraced(function* ({
    updates = [],
    suspended,
    writes = [],
    input,
    requests = [],
  }: {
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

    const causes: { since: number | undefined }[] = [
      ...updates,
      ...writes.map(({ delivery }) => delivery),
    ];

    // Creates the call for a key on its first use. A later use from an earlier
    // input position moves unfinished work there, so that input waits for it.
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

    for (const { outbox, delivery } of writes) {
      yield* tx.put(destinations.get(outbox)!.table, delivery);
    }

    const saved = yield* Effect.forEach(updates, save, { concurrency: 1 });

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
            const key = yield* tx.memoKey(answers.get(functionId)!, input);
            return yield* need({ functionId, key, input }, parent.since);
          }),
        );

        for (const edge of edges) {
          yield* tx.put(recorded.get(parent.functionId)!.edges, edge);
        }
      }
    }

    // An indeterminate child settles its parents. A stopped child leaves them
    // suspended, so they can continue after a reopen.
    for (;;) {
      const { calls, requests } = yield* unsettled(tx);
      const lost = new Set<string>();

      for (const { indeterminate } of recorded.values()) {
        for (const { id } of yield* tx.query(indeterminate)) {
          lost.add(id);
        }
      }

      const abandoned = [...calls.values()].flatMap((call) => {
        const next = LogicalCall.abandon(call, requests, lost);
        return next === call ? [] : [next];
      });

      if (!abandoned.length) {
        break;
      }

      for (const parent of abandoned) {
        causes.push(parent);
        yield* save(parent);
      }
    }

    // A worker can answer calls from several inputs together. Everything that
    // follows counts toward the earliest, so no wait ends before its work does.
    const earliest = Math.min(...causes.map(({ since }) => since ?? Infinity));
    const at = input?.receipt.since ?? (Number.isFinite(earliest) ? earliest : undefined);

    for (const use of requests) {
      yield* need(use, undefined);
    }

    // Registration orders each query after the calls whose history it reads.
    for (const { view, outbox } of queries) {
      for (const use of yield* tx.newUses(view)) {
        yield* need(use, at);
      }

      if (outbox === undefined) {
        continue;
      }

      const changes = yield* tx.changes(view);

      if (changes.length) {
        const delivery: Delivery = {
          deliveryId: SecureRandom.uuidV4Unsafe(),
          sequence: sequence++,
          attempt: 0,
          since: at,
          changes,
          status: DeliveryStatus.cases.Queued.make({}),
        };

        yield* tx.put(destinations.get(outbox)!.table, delivery);
      }
    }

    yield* tx.put(clock, { position: input?.receipt.since ?? last.position, sequence });
  });

  const commit = <A>(
    step: Effect.Effect<
      A,
      EngineError | DatabaseError | ViewError | Schema.SchemaError,
      Transaction
    >,
  ) => db.transaction(step).pipe(dataErrors);

  const isRunning = (call: PhysicalCall.PhysicalCall): call is PhysicalCall.Running =>
    call.status === "running";

  const running = Effect.fnUntraced(function* (read: Reads) {
    const calls: PhysicalCall.PhysicalCall[] = [];

    for (const table of physicalTables.values()) {
      calls.push(...(yield* read.query(table.running)));
    }

    return calls.filter(isRunning);
  });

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

    for (const { view } of plans) {
      for (const { key } of yield* db.uses(view)) {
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
    const attempts = new Map<string, PhysicalCall.Attempt[]>();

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

    for (const [outbox, [head]] of yield* unacknowledged(db)) {
      const attempt = head && Outbox.next(head, destinations.get(outbox)!.retry);

      if (attempt) {
        attempts.set(outbox, [attempt]);
      }
    }

    return attempts;
  }, EngineError.refail);

  // Whether the inputs through `position` still wait for calls or deliveries, and
  // the error that will never let them finish, if there is one.
  const unfinished = Effect.fnUntraced(function* (position: number, awaited: ReadonlySet<string>) {
    const work = yield* needed(awaited);
    const within = ({ since }: { since: number | undefined }) => (since ?? Infinity) <= position;

    const waitingOn = (test: (call: LogicalCall.LogicalCall) => boolean) =>
      LogicalCall.waitingOn(
        [...work.calls.values()].filter(test).map(({ logicalCallId }) => logicalCallId),
        work,
      );

    // An outbox delivers in order, so a later delivery waits for the first.
    const heads = [...(yield* unacknowledged(db))].flatMap(([outbox, rows]) =>
      rows.some(within) ? [{ outbox, ...rows[0]! }] : [],
    );

    // Work belongs to the input that unlocked it. Once that is done, an input still
    // waits for whatever it would ask for alone, even when a later one asked first.
    let calls = waitingOn(within);

    if (!calls.length && !heads.length && work.calls.size) {
      const accepted = through(position);
      const keys = new Set<string>();

      for (const { view } of plans) {
        const uses = yield* db.uses(over(view, accepted)).pipe(
          // The pipeline may never have been in this state, so it can't fail there.
          Effect.catchTag("ViewError", () => Effect.succeed([])),
        );

        for (const { key } of uses) {
          keys.add(key);
        }
      }

      calls = waitingOn(({ memoKey }) => keys.has(memoKey));
    }

    const exhausted = heads.find(({ status }) => Outbox.exhausted(status));

    const undeliverable =
      exhausted &&
      error(
        Undeliverable.make({
          outbox: exhausted.outbox,
          deliveryId: exhausted.deliveryId,
          attempts: exhausted.attempt,
        }),
      );

    const failure =
      stoppedBy(calls) ??
      undeliverable ??
      heads.map(({ deliveryId }) => stops.get(deliveryId)).find((stop) => stop !== undefined);

    return { remains: calls.length > 0 || heads.length > 0, failure };
  }, EngineError.refail);

  // Starts reading a query over the inputs accepted so far. Each run of
  // `resume` goes as far as recorded answers allow. It returns the rows,
  // or the calls it needs first, whether it created any of them, and the error
  // that will never let them finish, if there is one.
  const read = Effect.fnUntraced(function* (query: Query<Fields>) {
    const unknown = calledFunctions(query).find((id) => !functions.has(id));

    if (unknown !== undefined) {
      return yield* error(`Unknown function: ${unknown}`);
    }

    const missing = [...inputs(query)].find((id) => !sources.has(id));

    if (missing !== undefined) {
      return yield* error(`Unknown input: ${missing}`);
    }

    const { position } = (yield* db.get(clock, "")) ?? { position: 0 };
    const progress = yield* db.read(install("finite", { id: "", query }), through(position));

    const resume = Effect.gen(function* () {
      const { rows, needs } = yield* progress;
      const find = ({ functionId, key }: Use) => db.get(recorded.get(functionId)!.table, key);
      const calls = yield* Effect.forEach(needs, find, { concurrency: 1 });
      const missing = needs.filter((_, index) => !calls[index]);

      if (missing.length) {
        yield* commit(advance({ requests: missing }));
      }

      const waiting = yield* Effect.forEach(needs, find, { concurrency: 1 });
      const ids = waiting.map((call) => call!.logicalCallId);
      const work = yield* unsettled(db);
      const failure = stoppedBy(LogicalCall.waitingOn(ids, work));
      return { rows, needs: ids, created: missing.length > 0, failure };
    }).pipe(
      // A result that doesn't fit the query's schema is the caller's mistake, which
      // evaluations report apart from an engine failure.
      Effect.mapError((e) => {
        const cause = Predicate.isTagged(e, "ViewError") ? e.cause : e;
        return Schema.isSchemaError(cause) || Schema.is(EngineError)(cause) ? cause : error(cause);
      }),
    );

    return { resume };
  }, EngineError.refail);

  // Appends a batch, or returns the receipt of the one that used this ID first.
  const accept = (inbox: string, id: string, events: readonly unknown[]) =>
    commit(
      Effect.gen(function* () {
        const tx = yield* Transaction;
        const accepted = yield* tx.get(receipts, encode([inbox, id]));

        if (accepted) {
          return { receipt: accepted, created: false };
        }

        // A receipt fences an input prefix. Descendants inherit the position of
        // the work that unlocked them, even when newer inputs have arrived.
        const { position } = (yield* tx.get(clock, "")) ?? { position: 0 };
        const since = position + 1;
        const receipt = { inbox, batch: id, id: SecureRandom.uuidV4Unsafe(), since };
        yield* advance({ input: { receipt, events } });
        return { receipt, created: true };
      }),
    ).pipe(EngineError.refail);

  // How the last physical call of each call or delivery ended.
  const endings = Effect.fnUntraced(function* (read: Reads) {
    const found = new Map<string, PhysicalCall.Ended & { readonly attempt: number }>();

    for (const { all } of physicalTables.values()) {
      for (const call of yield* read.query(all)) {
        for (const member of call.calls) {
          const { logicalCallId, attempt } = member;
          const last = found.get(logicalCallId);

          // A suspended attempt runs again under the same number, so any other
          // reply to that attempt came later.
          if (
            !last ||
            attempt > last.attempt ||
            (attempt === last.attempt && Predicate.isTagged(last.reply, "Suspended"))
          ) {
            found.set(logicalCallId, { attempt, reply: PhysicalCall.replyOf(call, member) });
          }
        }
      }
    }

    return found;
  });

  // A restart loses the reply channel of every running call without a lease.
  const recover = (leased: ReadonlySet<string>) =>
    commit(
      Effect.gen(function* () {
        const tx = yield* Transaction;
        const { calls } = yield* unsettled(tx);
        const deliveries = yield* unacknowledged(tx);
        const waiting = new Set<string>();

        for (const call of yield* running(tx)) {
          if (leased.has(call.physicalCallId)) {
            for (const member of call.calls) {
              waiting.add(member.logicalCallId);
            }
          } else {
            const { table } = physicalTables.get(call.functionId)!;
            yield* tx.put(table, { ...call, status: "indeterminate" });
          }
        }

        const last = yield* endings(tx);

        const updates = [...calls.values()].flatMap((call) => {
          if (waiting.has(call.logicalCallId)) {
            return [];
          }

          const next = LogicalCall.recover(
            call,
            last.get(call.logicalCallId),
            retry(call.functionId).maxAttempts,
          );

          return next === call ? [] : [next];
        });

        const writes = [...deliveries].flatMap(([outbox, rows]) =>
          rows.flatMap((row): Write[] => {
            if (waiting.has(row.deliveryId)) {
              return [];
            }

            const delivery = Outbox.recover(
              row,
              last.get(row.deliveryId),
              destinations.get(outbox)!.retry.maxAttempts,
            );

            return delivery === row ? [] : [{ outbox, delivery }];
          }),
        );

        if (updates.length || writes.length) {
          yield* advance({ updates, writes });
        }
      }),
    ).pipe(EngineError.refail);

  const moveDelivery = Effect.fnUntraced(function* (
    outbox: string,
    deliveryId: string,
    step: (row: Delivery) => Delivery,
  ) {
    const tx = yield* Transaction;
    const row = (yield* tx.get(destinations.get(outbox)!.table, deliveryId))!;
    yield* advance({ writes: [{ outbox, delivery: step(row) }] });
  });

  const moveCalls = Effect.fnUntraced(function* (
    ids: readonly string[],
    step: (call: LogicalCall.LogicalCall) => LogicalCall.LogicalCall,
    suspended?: Parameters<typeof advance>[0]["suspended"],
  ) {
    const tx = yield* Transaction;
    const { calls } = yield* unsettled(tx);
    const updates = ids.map((logicalCallId) => step(calls.get(logicalCallId)!));
    return yield* advance({ updates, ...(suspended && { suspended }) });
  });

  const stop = (id: string, ids: readonly string[], error: EngineError) =>
    destinations.has(id)
      ? moveDelivery(id, ids[0]!, (row) => Outbox.stop(row, error))
      : moveCalls(ids, (call) => LogicalCall.stop(call, error));

  const finish = (
    running: PhysicalCall.Running,
    outcome: PhysicalCall.Outcome,
    at: number,
    alongside: Alongside,
  ) =>
    commit(
      Effect.gen(function* () {
        yield* land(alongside);
        const tx = yield* Transaction;
        const { functionId: id, physicalCallId } = running;
        const outbox = destinations.get(id);
        const ids = running.calls.map(({ logicalCallId }) => logicalCallId);
        const known = outbox ? Outbox.diagnostic(outcome) : outcome;
        yield* tx.put(physicalTables.get(id)!.table, PhysicalCall.finish(running, known, at));

        if (PhysicalCall.Outcome.$is("Rejected")(known)) {
          return yield* stop(id, ids, known.error);
        }

        if (outbox) {
          return yield* moveDelivery(id, ids[0]!, (row) =>
            Outbox.settle(row, PhysicalCall.replyAt(known, 0), outbox.retry.maxAttempts),
          );
        }

        const { maxAttempts } = retry(id);

        const replies = new Map(
          ids.map((logicalCallId, index) => [logicalCallId, PhysicalCall.replyAt(known, index)]),
        );

        return yield* moveCalls(
          ids,
          (call) => LogicalCall.settle(call, replies.get(call.logicalCallId), maxAttempts),
          { physicalCallId, replies },
        );
      }),
    ).pipe(
      PhysicalCall.Outcome.$is("Rejected")(outcome)
        ? holding(
            running.calls.map(({ logicalCallId }) => logicalCallId),
            outcome.error,
          )
        : Function.identity,
    );

  return {
    ready,
    unfinished,
    running: running(db).pipe(EngineError.refail),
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
          yield* land(alongside);
          const tx = yield* Transaction;
          const { functionId: id, calls } = physicalCall;
          yield* tx.put(physicalTables.get(id)!.table, physicalCall);

          if (destinations.has(id)) {
            return yield* moveDelivery(id, calls[0].logicalCallId, Outbox.start);
          }

          return yield* moveCalls(
            calls.map(({ logicalCallId }) => logicalCallId),
            LogicalCall.start,
          );
        }),
      ).pipe(EngineError.refail),
    // Records work that could not be dispatched as stopped.
    stop: (id: string, ids: readonly string[], error: EngineError) =>
      commit(stop(id, ids, error)).pipe(holding(ids, error), EngineError.refail),
    // An answer can make a view fail, such as by an overflow. Stop the call then,
    // as for a malformed reply. An unavailable database says nothing about the answer.
    settle: (
      running: PhysicalCall.Running,
      outcome: PhysicalCall.Outcome,
      at: number,
      alongside: Alongside,
    ) =>
      finish(running, outcome, at, alongside).pipe(
        Effect.catchTag("EngineError", (error) =>
          finish(running, PhysicalCall.Outcome.Rejected({ error }), at, alongside),
        ),
        EngineError.refail,
      ),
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
