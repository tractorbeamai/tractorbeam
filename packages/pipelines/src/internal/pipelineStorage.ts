import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Graph from "effect/Graph";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  type Answers,
  type DatabaseError,
  type Source,
  table,
  Transaction,
  type Database,
  over,
  type Use,
  view,
  type ViewError,
} from "./database.ts";
import { EngineError } from "./engineError.ts";
import * as Fn from "./fn.ts";
import * as LogicalCall from "./logicalCall.ts";
import { Status } from "./logicalCall.ts";
import * as Outbox from "./outbox.ts";
import * as PhysicalCall from "./physicalCall.ts";
import type * as Pipeline from "./pipeline.ts";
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

type Write = Effect.Effect<void, DatabaseError | Schema.SchemaError, Transaction>;

const error = (cause: unknown) => EngineError.make({ cause });

const Receipt = Schema.Struct({
  inbox: Schema.String,
  key: Schema.String,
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

// Planning needs the same relations as registration, without installing them or
// recovering work from a previous run.
const layout = Effect.fnUntraced(function* (pipeline: Pipeline.LogicalPlan) {
  // TODO: Check plan compatibility and migrate retained state on upgrades.
  // Deployment revisions must not reset receipts or pending deliveries.
  const name = (kind: string, ...id: readonly string[]) =>
    [pipeline.name, kind, ...id].map(escape).join("/");

  // Each function and outbox gets its own tables so each table has one row type.

  // The latest input's position and the next sequence number.
  const clock = table(
    name("clock"),
    Schema.Struct({ position: Schema.Int, sequence: Schema.Int }),
    {
      key: () => "",
    },
  );

  const receipts = table(name("records"), Receipt, {
    key: ({ inbox, key }) => encode([inbox, key]),
  });

  const received = new Map(
    pipeline.inboxes.map(({ id, schema }) => {
      const fields = (schema as Schema.Struct<Fields>).fields;
      // Keep the inbox's own names even when an event contains our bookkeeping fields.
      const names = new Set(Object.keys(fields).map((key) => key.toLowerCase()));
      let prefix = "tb_";

      while (names.has(`${prefix}since`) || names.has(`${prefix}index`)) {
        prefix += "_";
      }

      const position = `${prefix}since`;
      const offset = `${prefix}index`;

      const row = Schema.Struct({
        ...Rec.map(fields, Schema.toType),
        [position]: Schema.Int,
        [offset]: Schema.Int,
      });

      const events = table(name("inbox", id), row, {
        key: (value) => encode([value[position], value[offset]]),
      });

      const event = Rec.map(fields, (field, key) => expression(field, { path: [key] }));

      return [
        id,
        {
          table: events,
          put: (tx: Transaction["Service"], since: number, index: number, value: unknown) =>
            tx.put(events, { ...(value as object), [position]: since, [offset]: index }),
          all: from(events).select(() => event),
          through: (through: number) =>
            from(events)
              .where(() => lte(expression(Schema.Int, { path: [position] }), through))
              .select(() => event),
        },
      ];
    }),
  );

  const functions = new Map(pipeline.functions.map((fn) => [fn.id, fn]));
  const outboxes = new Set(pipeline.outboxes.map(({ id }) => id));

  // The history of each function and outbox. A delivery is a call to its outbox.
  const history = new Map(
    [
      ...pipeline.functions.map(({ id, input, output, error }) => ({
        id,
        input: Schema.toType(input),
        output,
        error,
        status: Fn.status(Schema.toType(output), Schema.toType(error)),
      })),
      ...pipeline.outboxes.map(({ id, query }) => ({
        id,
        input: Outbox.Input(query),
        output: Schema.Void,
        error: Schema.String,
        status: Outbox.Status,
      })),
    ].map(({ id, input, output, error, status }) => {
      const calls = table(name("calls", id), LogicalCall.LogicalCall(input, status), {
        key: (call) => call.memoKey,
      });

      const physicalCalls = table(
        name("physicalCalls", id),
        PhysicalCall.PhysicalCall({ output, error }),
        { key: (call) => call.physicalCallId },
      );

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
        id,
        {
          table: calls,
          physicalCalls,
          attempts: from(physicalCalls).select((call) => call),
          running: from(physicalCalls)
            .where((call) => eq(call.status, "running"))
            .select((call) => call),
          unsettled,
          settled: from(calls)
            .where(({ status }) =>
              or(
                eq(status._tag, "Succeeded"),
                eq(status._tag, "Failed"),
                eq(status._tag, "Indeterminate"),
              ),
            )
            .select((call) => ({ key: call.memoKey })),
          unsuccessful: from(calls)
            .where(({ status }) => or(eq(status._tag, "Failed"), eq(status._tag, "Indeterminate")))
            .select((call) => call),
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

  // Only functions can suspend to request child calls.
  const dependencies = new Map(
    pipeline.functions.map(({ id }) => {
      const edges = table(name("dependencies", id), LogicalCall.Dependency, {
        key: ({ parentLogicalCallId, sequence }) => encode([parentLogicalCallId, sequence]),
      });

      const requests = from(edges)
        .semiJoin(history.get(id)!.unsettled, (edge, call) =>
          eq(edge.parentLogicalCallId, call.logicalCallId),
        )
        .select((edge) => edge);

      return [id, { edges, requests }];
    }),
  );

  // What each name in a query refers to in storage.
  const sources = new Map<string, Source>();

  for (const [id, { all }] of received) {
    sources.set(id, all);
  }

  for (const fn of pipeline.functions) {
    const { table, physicalCalls } = history.get(fn.id)!;
    const { edges } = dependencies.get(fn.id)!;
    sources.set(fn.logicalCalls.id, LogicalCall.visible(table));
    sources.set(fn.dependencies.id, LogicalCall.visibleDependencies(edges));
    sources.set(fn.physicalCalls.id, PhysicalCall.visible(physicalCalls));
  }

  for (const outbox of pipeline.outboxes) {
    const { table, physicalCalls } = history.get(outbox.id)!;
    sources.set(outbox.deliveries.id, Outbox.visible(table));
    sources.set(outbox.physicalCalls.id, PhysicalCall.visible(physicalCalls));
  }

  const answers = new Map(
    pipeline.functions.map((fn): [string, Answers] => {
      const { table, settled } = history.get(fn.id)!;

      const recorded = from(table)
        .where((call) => eq(call.status._tag, "Succeeded"))
        .select((call) => ({ key: call.memoKey, value: call.status.value }));

      return [
        fn.id,
        {
          key: Fn.keyParts(fn),
          input: Schema.toType(fn.input),
          settled,
          // Every function's success has a value.
          recorded: recorded as Answers["recorded"],
        },
      ];
    }),
  );

  // A name covers the query too, so a cursor can't resume a different one.
  const install = (kind: string, { id, query }: { id: string; query: Query<Fields> }) =>
    view(name(kind, id, encode(query[Plan])), query, { sources, answers });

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

  const finite = Effect.fnUntraced(function* (query: Query<Fields>) {
    const unknown = calledFunctions(query).find((id) => !functions.has(id));

    if (unknown !== undefined) {
      return yield* error(`Unknown function: ${unknown}`);
    }

    const missing = [...inputs(query)].find((id) => !sources.has(id));

    if (missing !== undefined) {
      return yield* error(`Unknown input: ${missing}`);
    }

    return install("finite", { id: "", query });
  });

  const tables = [
    clock,
    receipts,
    ...Array.from(received.values(), ({ table }) => table),
    ...[...history.values()].flatMap(({ table, physicalCalls }) => [table, physicalCalls]),
    ...Array.from(dependencies.values(), ({ edges }) => edges),
  ];

  return {
    tables,
    dependencies,
    clock,
    receipts,
    received,
    functions,
    outboxes,
    history,
    answers,
    finite,
    views,
    plans,
    queries,
  };
});

export const describe = Effect.fnUntraced(function* (pipeline: Pipeline.LogicalPlan) {
  const { history, plans, views, finite, tables } = yield* layout(pipeline);

  const calls = new Map(
    Array.from(history, ([name, { table, physicalCalls }]) => [name, { table, physicalCalls }]),
  );

  return { history: calls, plans, views, finite, tables };
});

/**
 * Everything one pipeline has recorded, in the engine's terms. Each write lands
 * whole, with the calls, view versions and deliveries that follow from it.
 */
export const make = Effect.fnUntraced(function* (
  pipeline: Pipeline.LogicalPlan,
  db: Database["Service"],
  retry: (id: string) => Retry,
) {
  const {
    tables,
    dependencies,
    clock,
    receipts,
    received,
    functions,
    outboxes,
    history,
    answers,
    finite,
    views,
    plans,
    queries,
  } = yield* layout(pipeline);

  yield* db.define(...tables, ...queries.map(({ view }) => view));

  // The calls and deliveries without an outcome, and what they have requested.
  // A request's child can belong to another function, so callers match the two here.
  const unsettled = Effect.fnUntraced(function* (read: Reads) {
    const calls: LogicalCall.LogicalCall[] = [];
    const requests: LogicalCall.Dependency[] = [];

    for (const queries of history.values()) {
      calls.push(...(yield* read.query(queries.unsettled)));
    }

    for (const queries of dependencies.values()) {
      requests.push(...(yield* read.query(queries.requests)));
    }

    return {
      calls: new Map(calls.toSorted(inOrder).map((call) => [call.logicalCallId, call])),
      requests: Map.groupBy(requests.toSorted(inOrder), (edge) => edge.parentLogicalCallId),
    } satisfies LogicalCall.Unsettled;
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

  // Applies one transition with everything that follows from it: new calls
  // and deliveries.
  const advance = Effect.fnUntraced(function* ({
    updates = [],
    suspended,
    position,
    requests = [],
  }: {
    updates?: readonly LogicalCall.LogicalCall[];
    // The replies that a physical call's members may be waiting on.
    suspended?: { physicalCallId: string; replies: ReadonlyMap<string, LogicalCall.Reply> };
    position?: number;
    // What a finite query uses. It has no input position.
    requests?: readonly Use[];
  }) {
    const tx = yield* Transaction;
    const last = (yield* tx.get(clock, "")) ?? { position: 0, sequence: 0 };
    let { sequence } = last;

    // Even an empty insert can produce a first result, such as count() = 0.
    // Advance the input before reading the changes that outboxes will deliver.
    if (position !== undefined) {
      yield* tx.put(clock, { position, sequence });
    }

    const span = yield* Effect.option(Effect.currentSpan);

    // What every call and delivery that this transition creates starts with.
    const fresh = {
      attempt: 0,
      status: LogicalCall.queued,
      readyAt: yield* Clock.currentTimeMillis,
      trace: Option.getOrUndefined(
        Option.map(span, ({ traceId, spanId, sampled }) => ({
          traceId,
          spanId,
          sampled,
        })),
      ),
    };

    const save = (call: LogicalCall.LogicalCall) =>
      tx.put(history.get(call.functionId)!.table, call);

    const causes = [...updates];

    // Creates the call for a key on its first use. A later use from an earlier
    // input position moves unfinished work there, so that input waits for it.
    const need = Effect.fnUntraced(function* (
      { functionId, key, input }: Use,
      since: number | undefined,
    ) {
      const call = yield* tx.get(history.get(functionId)!.table, key);

      if (!call) {
        return yield* save({
          functionId,
          sequence: sequence++,
          input,
          memoKey: key,
          since,
          logicalCallId: SecureRandom.uuidV4Unsafe(),
          ...fresh,
        });
      }

      if (LogicalCall.settled(call) || (call.since ?? Infinity) <= (since ?? Infinity)) {
        return call;
      }

      return yield* save({ ...call, since });
    });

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
          yield* tx.put(dependencies.get(parent.functionId)!.edges, edge);
        }
      }
    }

    // An indeterminate child settles its parents. A stopped child leaves them
    // suspended, so they can continue after a reopen.
    for (;;) {
      const { calls, requests } = yield* unsettled(tx);
      const lost = new Set<string>();

      for (const { indeterminate } of history.values()) {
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
    const at = position ?? (Number.isFinite(earliest) ? earliest : undefined);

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
        const deliveryId = SecureRandom.uuidV4Unsafe();

        yield* save({
          functionId: outbox,
          sequence: sequence++,
          input: { deliveryId, changes },
          memoKey: deliveryId,
          since: undefined,
          logicalCallId: deliveryId,
          ...fresh,
        });
      }
    }

    if (sequence !== last.sequence) {
      yield* tx.put(clock, { position: position ?? last.position, sequence });
    }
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

    for (const { running } of history.values()) {
      calls.push(...(yield* read.query(running)));
    }

    return calls.filter(isRunning);
  });

  // The unsettled calls, without the queued ones that nothing needs. Those don't
  // start, and no insert waits for them. `awaited` names the calls that running
  // finite queries wait for. An outbox delivers in order, so it needs only its
  // oldest unacknowledged delivery, even one with no attempts left.
  const needed = Effect.fnUntraced(function* (awaited: ReadonlySet<string>) {
    const { calls, requests } = yield* unsettled(db);
    const ids = new Set(awaited);
    const keys = new Set<string>();

    for (const { childLogicalCallId } of [...requests.values()].flat()) {
      ids.add(childLogicalCallId);
    }

    for (const outbox of outboxes) {
      const { unsettled, unsuccessful } = history.get(outbox)!;
      const waiting = [...(yield* db.query(unsettled)), ...(yield* db.query(unsuccessful))];
      const [oldest] = waiting.toSorted(inOrder);

      if (oldest) {
        ids.add(oldest.logicalCallId);
      }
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

  // The attempts that can start once their time comes, by function or outbox.
  const ready = Effect.fnUntraced(function* (awaited: ReadonlySet<string>) {
    const work = yield* needed(awaited);
    const attempts = new Map<string, PhysicalCall.Attempt[]>();

    const child = ({ request, childLogicalCallId }: LogicalCall.Dependency) =>
      Effect.map(
        db.query(history.get(request.functionId)!.withId(childLogicalCallId)),
        ([call]) => call!,
      );

    for (const call of work.calls.values()) {
      const { functionId, logicalCallId } = call;
      const next = LogicalCall.next(call, work);

      if (next) {
        const requests = work.requests.get(logicalCallId) ?? [];
        const attempt = yield* Replay.prepare(next, functions, requests, child);
        attempts.set(functionId, [...(attempts.get(functionId) ?? []), attempt]);
      }
    }

    return attempts;
  }, EngineError.refail);

  // Whether the inputs through `position` still wait for calls, and the error that
  // will never let them finish, if there is one. A delivery is done once recorded.
  const unfinished = Effect.fnUntraced(function* (position: number, awaited: ReadonlySet<string>) {
    const work = yield* needed(awaited);
    const accepted = through(position);
    const keys = new Set<string>();

    // An input waits for whatever it would ask for alone, even when a later one
    // asked first.
    for (const { view } of plans) {
      const uses = yield* db.uses(over(view, accepted)).pipe(
        // The pipeline may never have been in this state, so it can't fail there.
        Effect.catchTag("ViewError", () => Effect.succeed([])),
      );

      for (const { key } of uses) {
        keys.add(key);
      }
    }

    // It also waits for calls that its answers unlocked together with later inputs.
    const ids = [...work.calls.values()]
      .filter(({ since, memoKey }) => (since ?? Infinity) <= position || keys.has(memoKey))
      .map(({ logicalCallId }) => logicalCallId);

    const calls = LogicalCall.waitingOn(ids, work);
    return { remains: calls.length > 0, failure: stoppedBy(calls) };
  }, EngineError.refail);

  // Starts reading a query over the inputs accepted so far. Each run of
  // `resume` goes as far as recorded answers allow. It returns the rows,
  // or the calls it needs first, whether it created any of them, and the error
  // that will never let them finish, if there is one.
  const read = Effect.fnUntraced(function* (query: Query<Fields>) {
    const target = yield* finite(query);
    const { position } = (yield* db.get(clock, "")) ?? { position: 0 };
    const progress = yield* db.read(target, through(position));

    const resume = Effect.gen(function* () {
      const { rows, needs } = yield* progress;
      const find = ({ functionId, key }: Use) => db.get(history.get(functionId)!.table, key);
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

  const accept = (inbox: string, rows: readonly Pipeline.Input[]) =>
    commit(
      Effect.gen(function* () {
        const tx = yield* Transaction;
        const target = received.get(inbox);

        if (!target) {
          return yield* error(`Unknown inbox: ${inbox}`);
        }

        yield* Effect.try({ try: () => encode(rows), catch: error });
        const { position } = (yield* tx.get(clock, "")) ?? { position: 0 };
        const receipt = { id: SecureRandom.uuidV4Unsafe(), since: position + 1 };
        let latest: typeof Receipt.Type | undefined;
        let index = 0;

        for (const { key, value } of rows) {
          if (key !== undefined) {
            const accepted = yield* tx.get(receipts, encode([inbox, key]));

            if (accepted) {
              if (!latest || accepted.since > latest.since) {
                latest = accepted;
              }

              continue;
            }

            yield* tx.put(receipts, { inbox, key, ...receipt });
          }

          yield* target.put(tx, receipt.since, index++, value);
        }

        // A replay can span several commits. Waiting through the latest covers
        // every requested record without picking up unrelated later work.
        if (index === 0 && latest) {
          return { receipt: latest, created: false };
        }

        yield* advance({ position: receipt.since });
        return { receipt, created: true };
      }),
    ).pipe(EngineError.refail);

  // How the last physical call of each call or delivery ended.
  const endings = Effect.fnUntraced(function* (read: Reads) {
    const found = new Map<string, PhysicalCall.Ended & { readonly attempt: number }>();

    for (const { attempts } of history.values()) {
      for (const call of yield* read.query(attempts)) {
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
        const waiting = new Set<string>();

        for (const call of yield* running(tx)) {
          if (leased.has(call.physicalCallId)) {
            for (const member of call.calls) {
              waiting.add(member.logicalCallId);
            }
          } else {
            const { physicalCalls } = history.get(call.functionId)!;
            yield* tx.put(physicalCalls, { ...call, status: "indeterminate" });
          }
        }

        const last = yield* endings(tx);
        const now = yield* Clock.currentTimeMillis;

        const updates = [...calls.values()].flatMap((call) => {
          const { logicalCallId, functionId } = call;

          if (waiting.has(logicalCallId)) {
            return [];
          }

          const next = LogicalCall.recover(call, last.get(logicalCallId), retry(functionId), now);
          return next === call ? [] : [next];
        });

        if (updates.length) {
          yield* advance({ updates });
        }
      }),
    ).pipe(EngineError.refail);

  // Moves calls to their next status.
  const move = Effect.fnUntraced(function* (
    ids: readonly string[],
    step: (call: LogicalCall.LogicalCall, index: number) => LogicalCall.LogicalCall,
    suspended?: Parameters<typeof advance>[0]["suspended"],
  ) {
    const tx = yield* Transaction;
    const { calls } = yield* unsettled(tx);
    const updates = ids.map((id, index) => step(calls.get(id)!, index));
    return yield* advance({ updates, ...(suspended && { suspended }) });
  });

  const finish = (
    running: PhysicalCall.Running,
    outcome: PhysicalCall.Outcome,
    at: number,
    close: Write,
  ) =>
    commit(
      Effect.gen(function* () {
        yield* close;
        const tx = yield* Transaction;
        const { functionId: id, physicalCallId } = running;
        const ids = running.calls.map(({ logicalCallId }) => logicalCallId);
        const known = outboxes.has(id) ? Outbox.diagnostic(outcome) : outcome;
        yield* tx.put(history.get(id)!.physicalCalls, PhysicalCall.finish(running, known, at));

        if (PhysicalCall.Outcome.$is("Rejected")(known)) {
          return yield* move(ids, (call) => LogicalCall.stop(call, known.error));
        }

        const replies = new Map(
          ids.map((logicalCallId, index) => [logicalCallId, PhysicalCall.replyAt(known, index)]),
        );

        return yield* move(
          ids,
          (call, index) =>
            LogicalCall.settle(call, PhysicalCall.replyAt(known, index), retry(id), at),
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
      for (const { physicalCalls } of history.values()) {
        const call = yield* db.get(physicalCalls, physicalCallId);

        if (call) {
          return isRunning(call) ? call : undefined;
        }
      }

      return undefined;
    }, EngineError.refail),
    start: (physicalCall: PhysicalCall.Running, reserve: Write) =>
      commit(
        Effect.gen(function* () {
          yield* reserve;
          const tx = yield* Transaction;
          const { functionId, calls } = physicalCall;
          yield* tx.put(history.get(functionId)!.physicalCalls, physicalCall);
          const ids = calls.map(({ logicalCallId }) => logicalCallId);
          return yield* move(ids, LogicalCall.start);
        }),
      ).pipe(EngineError.refail),
    // Records work that could not be dispatched as stopped.
    stop: (ids: readonly string[], error: EngineError) =>
      commit(move(ids, (call) => LogicalCall.stop(call, error))).pipe(
        holding(ids, error),
        EngineError.refail,
      ),
    // An answer can make a view fail, such as by an overflow. Stop the call then,
    // as for a malformed reply. An unavailable database says nothing about the answer.
    settle: (
      running: PhysicalCall.Running,
      outcome: PhysicalCall.Outcome,
      at: number,
      close: Write,
    ) =>
      finish(running, outcome, at, close).pipe(
        Effect.catchTag("EngineError", (error) =>
          finish(running, PhysicalCall.Outcome.Rejected({ error }), at, close),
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
