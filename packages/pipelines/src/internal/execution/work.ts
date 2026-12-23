import * as Schema from "effect/Schema";

import {
  bound,
  derive,
  relation,
  sourcesOf,
  view,
  type Lookup,
  type Relation,
  type Source,
  type View,
} from "../database/database.ts";
import { ParentSpan } from "../execution.ts";
import {
  add,
  and,
  asc,
  count,
  eq,
  type Expression,
  expression,
  type Fields,
  from,
  gt,
  isNotNull,
  isSome,
  lte,
  max,
  min,
  mul,
  or,
  type Query,
  when,
} from "../query.ts";
import type { History, PipelinePlan, Use, Uses } from "../registration/pipelinePlan.ts";
import { Status } from "./logicalCall.ts";
import type * as PhysicalCall from "./physicalCall.ts";

// Which work is needed, which can start and which is finished. These are queries for
// the database to run, so nothing here reads a row.

const Id = Schema.Struct({ id: Schema.String });

// Any function's call or any outbox's delivery, with its input still encoded.
const Call = Schema.Struct({
  pipeline: Schema.String,
  // The pipeline's place among those of its engine.
  place: Schema.Int,
  // Names the function or outbox, and its pipeline.
  lane: Schema.String,
  functionId: Schema.String,
  logicalCallId: Schema.String,
  memoKey: Schema.String,
  sequence: Schema.Int,
  since: Schema.NullOr(Schema.Int),
  attempt: Schema.Int,
  readyAt: Schema.Finite,
  trace: Schema.UndefinedOr(ParentSpan),
  input: Schema.Json,
  status: Schema.Literals(Object.keys(Status.cases) as (keyof typeof Status.cases)[]),
});

const Request = Schema.Struct({
  parent: Schema.String,
  sequence: Schema.Int,
  physicalCallId: Schema.String,
  child: Schema.String,
});

const Outcome = Schema.Struct({ id: Schema.String, status: Schema.Json });
const Key = Schema.Struct({ key: Schema.String });

type Tag = (typeof Call.Type)["status"];

const among = <R extends string>(tag: Expression<Tag, R>, first: Tag, ...rest: readonly Tag[]) => {
  const is = (name: Tag): Expression<boolean, R> => eq(tag, name) as Expression<boolean, R>;
  return or<Expression<boolean, R>, Expression<boolean, R>[]>(is(first), ...rest.map(is));
};

export const ids = (name: string, ids: Iterable<string>) =>
  relation(name, Id, { schema: Id, values: Array.from(ids, (id) => ({ id })) });

export type Ids = Relation<typeof Id.fields>;

/** Every row of each member. */
export const union = <F extends Fields>(
  id: string,
  schema: Schema.Struct<F>,
  members: Iterable<{ readonly source: Source }>,
) => relation(id, schema, { schema, union: Array.from(members, ({ source }) => source) });

// The engine asks these questions often, so each query is built once. The functions that
// ask them say what each name refers to.
const named = <F extends Fields>(id: string, schema: Schema.Struct<F>) => ({
  kind: "view" as const,
  id,
  schema,
});

const Unsettled = named("unsettled", Call);
const Idle = named("idle", Id);
const Awaited = named("awaited", Id);
const Clock = bound(0);

// The unsettled calls that anything needs.
const Outstanding = from(Unsettled)
  .antiJoin(
    from(Idle)
      .antiJoin(Awaited, (call, { id }) => eq(call.id, id))
      .select((call) => call),
    (call, { id }) => eq(call.logicalCallId, id),
  )
  .select((call) => call);

const Accepted = from(named("outstanding", Outstanding.schema))
  .where((call) => isNotNull(call.since))
  .semiJoin(Clock, (call, { at }) => lte(call.since, at))
  .select((call) => ({ id: call.logicalCallId }));

const Shared = from(named("outstanding", Outstanding.schema))
  .semiJoin(named("keys", Key), (call, use) => eq(call.memoKey, use.key))
  .select((call) => ({ id: call.logicalCallId }));

const Startable = from(named("outstanding", Outstanding.schema))
  .where((call) => among(call.status, "Queued", "Retrying", "Suspended"))
  .antiJoin(named("blocked", Id), (call, { id }) => eq(call.logicalCallId, id))
  .select((call) => call);

const Queue = from(named("startable", Startable.schema))
  .extend((call) => ({
    first: min(call.sequence).over({ orderBy: call.sequence, partitionBy: call.lane }),
  }))
  .semiJoin(Clock, (call, { at }) => lte(call.readyAt, at))
  .select((call) => ({
    pipeline: call.pipeline,
    place: call.place,
    functionId: call.functionId,
    logicalCallId: call.logicalCallId,
    sequence: call.sequence,
    first: call.first,
    attempt: call.attempt,
    readyAt: call.readyAt,
    trace: call.trace,
    input: call.input,
    status: call.status,
  }));

const Next = from(Unsettled)
  .semiJoin(Clock, (call, { at }) => gt(call.readyAt, at))
  .aggregate((call) => ({ at: min(call.readyAt) }));

const Attempt = Schema.Struct({ id: Schema.String, attempt: Schema.Int });

// A suspended call resumes under its own number, as in `LogicalCall.ordinal`.
const Still = from(named("attempts", Attempt))
  .semiJoin(named("startable", Startable.schema), (next, call) =>
    and(
      eq(next.id, call.logicalCallId),
      eq(next.attempt, add(call.attempt, when(eq(call.status, "Suspended"), 0).otherwise(1))),
    ),
  )
  .select((next) => next);

/** One pipeline's work, as relations that the database keeps current. */
export type Work = Omit<ReturnType<typeof make>, "definitions">;

/**
 * Defines one pipeline's work. `definitions` lists the views behind it, each after
 * those it reads.
 */
export function make({ id: pipeline, name, histories, order }: PipelinePlan, place: number) {
  const definitions: View<unknown>[] = [];
  const all = [...histories.values()];

  const define = <F extends Fields>(
    keeps: View<unknown>["keeps"],
    id: string,
    query: Query<F>,
    ...reads: readonly Relation<any>[]
  ) => {
    const source = view(name("work", id), query, { sources: sourcesOf(...reads), keeps });
    definitions.push(source);
    return relation(id, query.schema, source);
  };

  // The other relations read these often, so each is computed once per transaction.
  const keep = <F extends Fields>(
    id: string,
    query: Query<F>,
    ...reads: readonly Relation<any>[]
  ) => define("latest", id, query, ...reads);

  const members = all.map(({ id, outbox, calls }) => ({
    outbox,
    source: define(
      "none",
      `calls/${id}`,
      from(calls).select((call) => ({
        pipeline: expression(Schema.String, { literal: pipeline }),
        place: expression(Schema.Int, { literal: place }),
        lane: expression(Schema.String, { literal: name("work", id) }),
        functionId: call.functionId,
        logicalCallId: call.logicalCallId,
        memoKey: call.memoKey,
        sequence: call.sequence,
        since: call.since,
        attempt: call.attempt,
        readyAt: call.readyAt,
        trace: call.trace,
        input: call.input,
        status: call.status._tag,
      })),
    ).source,
  }));

  const calls = union("calls", Call, members);

  const outboxes = members.filter(({ outbox }) => outbox);
  const deliveries = union("deliveries", Call, outboxes);

  const edges = union(
    "edges",
    Request,
    all.flatMap(({ id, dependencies }) =>
      dependencies
        ? [
            define(
              "none",
              `requests/${id}`,
              from(dependencies).select((edge) => ({
                parent: edge.parentLogicalCallId,
                sequence: edge.sequence,
                physicalCallId: edge.physicalCallId,
                child: edge.childLogicalCallId,
              })),
            ),
          ]
        : [],
    ),
  );

  const outcomes = union(
    "outcomes",
    Outcome,
    all
      .filter((history) => !history.outbox)
      .map(({ id, calls }) =>
        define(
          "none",
          `outcomes/${id}`,
          from(calls)
            .where((call) => among(call.status._tag, "Succeeded", "Failed"))
            .select((call) => ({ id: call.logicalCallId, status: call.status })),
        ),
      ),
  );

  // The IDs of the physical calls without a reply.
  const physicalCalls = union(
    "physicalCalls",
    Id,
    all.map(({ id, physicalCalls }) =>
      define(
        "none",
        `running/${id}`,
        from(physicalCalls)
          .where((call) => eq(call.status, "running"))
          .select((call) => ({ id: call.physicalCallId })),
      ),
    ),
  );

  const running = keep(
    "running",
    from(physicalCalls).select((call) => call),
    physicalCalls,
  );

  // The calls and deliveries without an outcome.
  const unsettled = keep(
    "unsettled",
    from(calls)
      .where((c) => among(c.status, "Queued", "Running", "Retrying", "Suspended", "Stopped"))
      .select((call) => call),
    calls,
  );

  // Those whose outcome will never be known.
  const lost = derive(
    "lost",
    from(calls)
      .where((call) => eq(call.status, "Indeterminate"))
      .select((call) => ({ id: call.logicalCallId })),
    calls,
  );

  // What the unsettled calls have requested.
  const requests = keep(
    "requests",
    from(edges)
      .semiJoin(unsettled, (edge, call) => eq(edge.parent, call.logicalCallId))
      .select((edge) => edge),
    edges,
    unsettled,
  );

  const suspended = from(unsettled)
    .where((call) => eq(call.status, "Suspended"))
    .select((call) => ({ id: call.logicalCallId }));

  const latest = from(requests)
    .semiJoin(suspended, (edge, call) => eq(edge.parent, call.id))
    .latestBy(
      (edge) => edge.parent,
      (edge) => edge.sequence,
    )
    .select((edge) => ({ parent: edge.parent, physicalCallId: edge.physicalCallId }));

  // The children that each suspended call last asked for. Earlier results are
  // replayed but must not wake the parent again.
  const waits = derive(
    "waits",
    from(requests)
      .semiJoin(latest, (edge, last) =>
        and(eq(edge.parent, last.parent), eq(edge.physicalCallId, last.physicalCallId)),
      )
      .select((edge) => ({ parent: edge.parent, child: edge.child })),
    requests,
    unsettled,
  );

  // An outbox delivers in order, so it needs only its oldest unacknowledged
  // delivery, even one with no attempts left.
  const oldest = (outboxes.length ? keep : derive)(
    "oldest",
    from(deliveries)
      .where((call) =>
        among(
          call.status,
          "Queued",
          "Running",
          "Retrying",
          "Suspended",
          "Stopped",
          "Failed",
          "Indeterminate",
        ),
      )
      .latestBy(
        (call) => call.functionId,
        (call) => mul(call.sequence, -1),
      )
      .select((call) => ({ id: call.logicalCallId })),
    deliveries,
  );

  const answered = from(waits)
    .antiJoin(unsettled, (wait, call) => eq(wait.child, call.logicalCallId))
    .select((wait) => ({ id: wait.parent }));

  // The suspended calls that no answer has reached yet.
  const blocked = keep(
    "blocked",
    from(suspended)
      .antiJoin(answered, (call, { id }) => eq(call.id, id))
      .select((call) => call),
    unsettled,
    waits,
  );

  const demanded = union(
    "demanded",
    Key,
    order.flatMap(({ levels }) => levels.flat().map(({ view }) => ({ source: view }))),
  );

  // The queued calls that nothing in the pipeline needs. None of them starts, and no
  // insert waits for one. A call that has started runs to its end.
  const idle = keep(
    "idle",
    from(unsettled)
      .where((call) => eq(call.status, "Queued"))
      .antiJoin(demanded, (call, use) => eq(call.memoKey, use.key))
      .antiJoin(requests, (call, edge) => eq(call.logicalCallId, edge.child))
      .antiJoin(oldest, (call, { id }) => eq(call.logicalCallId, id))
      .select((call) => ({ id: call.logicalCallId })),
    unsettled,
    demanded,
    requests,
    oldest,
  );

  const kept = { running, unsettled, idle, blocked };

  return {
    definitions,
    ...kept,
    // The functions and outboxes with unsettled calls.
    active: derive(
      "active",
      from(unsettled)
        .select((call) => ({ id: call.functionId }))
        .distinct(),
      unsettled,
    ),
    // The calls that the inputs through a position still wait for. A delivery has no
    // position: it is done once recorded.
    accepted: (awaited: Ids, position: number) =>
      derive("accepted", Accepted, outstanding([kept], awaited), bound(position)),
    // The outstanding calls that these uses share.
    shared: (awaited: Ids, uses: View<{ readonly key: string }>) =>
      derive("shared", Shared, outstanding([kept], awaited), relation("keys", Key, uses)),
    // The first stopped call that keeps these from finishing, if any.
    stopped: (waiting: Ids) => {
      const reached = relation("reached", Id, { seeds: waiting.source, edges: waits.source });

      return derive(
        "stopped",
        from(unsettled)
          .where((call) => eq(call.status, "Stopped"))
          .semiJoin(reached, (call, { id }) => eq(call.logicalCallId, id))
          .orderBy((call) => [asc(call.sequence)])
          .limit(1)
          .select((call) => ({ id: call.logicalCallId })),
        unsettled,
        reached,
      );
    },
    // The parent's own ID, if a chain of requests leads from these children back to it.
    cycle: (parent: string, children: Ids) => {
      const reached = relation("reached", Id, { seeds: children.source, edges: requests.source });
      const origin = ids("origin", [parent]);

      return derive(
        "cycle",
        from(reached)
          .semiJoin(origin, (call, { id }) => eq(call.id, id))
          .select((call) => call),
        reached,
        origin,
      );
    },
    // The suspended calls that wait for a child with no known result.
    abandoned: derive(
      "abandoned",
      from(unsettled)
        .semiJoin(
          from(waits)
            .semiJoin(lost, (wait, { id }) => eq(wait.child, id))
            .select((wait) => wait),
          (call, wait) => eq(call.logicalCallId, wait.parent),
        )
        .select((call) => ({ functionId: call.functionId, memoKey: call.memoKey })),
      unsettled,
      waits,
      lost,
    ),
    // The outcome of each distinct request that a call has made, in order.
    results: (dependencies: NonNullable<History["dependencies"]>, parent: string) => {
      const origin = ids("origin", [parent]);

      return derive(
        "results",
        from(dependencies)
          .semiJoin(origin, (edge, { id }) => eq(edge.parentLogicalCallId, id))
          .join(outcomes, (edge, call) => eq(edge.childLogicalCallId, call.id))
          .groupBy(({ left, right }) => ({ request: left.request, status: right.status }))
          .aggregate(({ left }) => ({ sequence: min(left.sequence) })),
        origin,
        outcomes,
      );
    },
  };
}

type Kept = Pick<Work, "unsettled" | "idle" | "blocked">;

const unsettledIn = (works: readonly Pick<Kept, "unsettled">[]) =>
  union(
    "unsettled",
    Call,
    works.map(({ unsettled }) => unsettled),
  );

// `awaited` names the calls that running finite queries wait for.
const outstanding = (works: readonly Pick<Kept, "unsettled" | "idle">[], awaited: Ids) =>
  derive(
    "outstanding",
    Outstanding,
    unsettledIn(works),
    union(
      "idle",
      Id,
      works.map(({ idle }) => idle),
    ),
    awaited,
  );

// The attempts that can start once their time comes.
const startable = (works: readonly Kept[], awaited: Ids) =>
  derive(
    "startable",
    Startable,
    outstanding(works, awaited),
    union(
      "blocked",
      Id,
      works.map(({ blocked }) => blocked),
    ),
  );

/**
 * The attempts that can start by now in several pipelines. `first` is the lowest
 * sequence number among those of the same function or outbox.
 */
export const queue = (works: readonly Kept[], awaited: Ids, now: number) =>
  derive("queue", Queue, startable(works, awaited), bound(now));

/**
 * When the next attempt comes due. It counts calls that nothing needs, since looking for
 * work too early is harmless.
 */
export const next = (works: readonly Kept[], now: number) =>
  derive("next", Next, unsettledIn(works), bound(now));

export type Ready = Omit<typeof Call.Type, "lane" | "memoKey" | "since">;

/** The attempts among these that can still start under the same number. */
export const still = (work: Kept, awaited: Ids, attempts: readonly PhysicalCall.Attempt[]) => {
  const values = attempts.map(({ logicalCallId: id, attempt }) => ({ id, attempt }));
  const candidates = relation("attempts", Attempt, { schema: Attempt, values });
  return derive("still", Still, startable([work], awaited), candidates);
};

/** How many requests a call has made. */
export function requested(dependencies: NonNullable<History["dependencies"]>, parent: string) {
  const origin = ids("origin", [parent]);

  return derive(
    "requested",
    from(dependencies)
      .semiJoin(origin, (edge, { id }) => eq(edge.parentLogicalCallId, id))
      .aggregate(() => ({ requests: count() })),
    origin,
  );
}

/** These calls to one function, numbered from 0 in the order given. */
export function members({ calls }: History, ids: readonly string[]) {
  const schema = Schema.Struct({ index: Schema.Int, id: Schema.String });
  const values = ids.map((id, index) => ({ index, id }));
  const members = relation("members", schema, { schema, values });

  return derive(
    "calls",
    from(members)
      .join(calls, (member, call) => eq(member.id, call.logicalCallId))
      .select(({ left, right }) => ({ index: left.index, call: right })),
    members,
  );
}

/** The uses that a finite query still waits for, each with its call if one exists. */
export function pending({ view }: Uses, { calls }: History, { settled }: Lookup) {
  const uses = relation(view.id, view.query.schema as Schema.Struct<UseFields>, view);

  return derive(
    "pending",
    from(uses)
      .antiJoin(settled, (use, done) => eq(use.key, done.key))
      .leftJoin(
        from(calls).select((call) => ({ key: call.memoKey, id: call.logicalCallId })),
        (use, call) => eq(use.key, call.key),
      )
      .select(({ left, right }) => ({ key: left.key, input: left.input, id: right.id })),
    uses,
  );
}

type UseFields = {
  readonly [K in Exclude<keyof Use, "functionId">]: Schema.Schema<Use[K]>;
};

/** The physical calls that lost their reply channel: those running without a lease. */
export const interrupted = (
  { physicalCalls }: History,
  leases: {
    kind: "table";
    id: string;
    schema: Schema.Struct<{ physicalCallId: typeof Schema.String }>;
  },
) =>
  from(physicalCalls)
    .where((call) => eq(call.status, "running"))
    .antiJoin(leases, (call, lease) => eq(call.physicalCallId, lease.physicalCallId))
    .select((call) => call);

/** The calls a restart left between attempts, each with the end of its last physical call. */
export function recoverable({ calls, physicalCalls }: History) {
  const members = from(physicalCalls).unnest(() => ({
    member: expression(Schema.Array(physicalCalls.schema.fields.calls.value), { path: ["calls"] }),
  }));

  const running = members
    .where((call) => eq(call.status, "running"))
    .select(({ member }) => ({ id: member.logicalCallId }));

  // A suspended attempt runs again under the same number, so any other reply to
  // that attempt came later.
  const endings = members.select(({ member, status }) => ({
    id: member.logicalCallId,
    status,
    result: member.result,
    rank: add(
      mul(member.attempt, 2),
      when(eq(status, "completed"), when(isSome(member.result), 1).otherwise(0)).otherwise(1),
    ),
  }));

  const last = from(endings)
    .groupBy((ending) => ({ id: ending.id }))
    .aggregate((ending) => ({ rank: max(ending.rank) }));

  const ended = from(endings)
    .semiJoin(last, (ending, final) => and(eq(ending.id, final.id), eq(final.rank, ending.rank)))
    .select(({ id, status, result }) => ({ id, status, result }))
    .distinct();

  return from(calls)
    .where((call) => among(call.status._tag, "Running", "Retrying", "Stopped"))
    .antiJoin(running, (call, member) => eq(call.logicalCallId, member.id))
    .leftJoin(ended, (call, ending) => eq(call.logicalCallId, ending.id))
    .select(({ left, right }) => ({ call: left, status: right.status, result: right.result }));
}
