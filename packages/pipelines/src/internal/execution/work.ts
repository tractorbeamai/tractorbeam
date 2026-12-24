import * as Schema from "effect/Schema";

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
  bound,
  relation,
  view,
  type Lookup,
  type Relation,
  type Source,
  type View,
} from "../query/query.ts";
import type { History, PipelinePlan, Use, Uses } from "../registration/plan.ts";
import { ParentSpan } from "./attempt.ts";
import type * as PhysicalCall from "./attempt.ts";
import { startableStatuses, Status } from "./call.ts";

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
  members: readonly Source[],
) => relation(id, schema, { schema, union: members });

const Attempt = Schema.Struct({ id: Schema.String, attempt: Schema.Int });

/** One pipeline's work, as relations that the database keeps current. */
export type Work = Omit<ReturnType<typeof make>, "definitions">;

/**
 * Defines one pipeline's work. `definitions` lists the views behind it, each after
 * those it reads.
 */
export function make(
  { id: pipeline, name, calls, physicalCalls, dependencies, histories, order }: PipelinePlan,
  place: number,
) {
  const definitions: View<unknown>[] = [];
  const schema = Schema.Struct({ id: Schema.String, lane: Schema.String, outbox: Schema.Boolean });

  const values = Array.from(histories.values(), ({ id, outbox }) => ({
    id,
    lane: name("work", id),
    outbox,
  }));

  const procedures = relation("procedures", schema, { schema, values });

  const keep = <F extends Fields>(id: string, query: Query<F>) => {
    const source = view(name("work", id), query, { keeps: "latest" });
    definitions.push(source);
    return source;
  };

  const running = keep(
    "running",
    from(physicalCalls)
      .where((call) => eq(call.status, "running"))
      .semiJoin(procedures, (call, procedure) => eq(call.functionId, procedure.id))
      .select((call) => ({ id: call.physicalCallId })),
  );

  // The calls and deliveries without an outcome.
  const unsettled = keep(
    "unsettled",
    from(calls)
      .where((c) => among(c.status._tag, "Queued", "Running", "Retrying", "Suspended", "Stopped"))
      .join(procedures, (call, procedure) => eq(call.functionId, procedure.id))
      .select(({ left: call, right: procedure }) => ({
        pipeline: expression(Schema.String, { literal: pipeline }),
        place: expression(Schema.Int, { literal: place }),
        lane: procedure.lane,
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
  );

  // Those whose outcome will never be known.
  const lost = view(
    "lost",
    from(calls)
      .where((call) => eq(call.status._tag, "Indeterminate"))
      .select((call) => ({ id: call.logicalCallId })),
  );

  // What the unsettled calls have requested.
  const requests = keep(
    "requests",
    from(dependencies)
      .semiJoin(unsettled, (edge, call) => eq(edge.parentLogicalCallId, call.logicalCallId))
      .select((edge) => ({
        parent: edge.parentLogicalCallId,
        sequence: edge.sequence,
        physicalCallId: edge.physicalCallId,
        child: edge.childLogicalCallId,
      })),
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
  const waits = view(
    "waits",
    from(requests)
      .semiJoin(latest, (edge, last) =>
        and(eq(edge.parent, last.parent), eq(edge.physicalCallId, last.physicalCallId)),
      )
      .select((edge) => ({ parent: edge.parent, child: edge.child })),
  );

  // An outbox delivers in order, so it needs only its oldest unacknowledged
  // delivery, even one with no attempts left.
  const oldest = (values.some(({ outbox }) => outbox) ? keep : view)(
    "oldest",
    from(calls)
      .semiJoin(procedures, (call, procedure) =>
        and(eq(call.functionId, procedure.id), eq(procedure.outbox, true)),
      )
      .where((call) =>
        among(
          call.status._tag,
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
    procedures,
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
  );

  const demanded = union(
    "demanded",
    Key,
    order.flatMap(({ levels }) => levels.flat().map(({ view }) => view)),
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
  );

  const kept = { running, unsettled, idle, blocked };

  return {
    definitions,
    ...kept,
    // The calls that the inputs through a position still wait for. A delivery has no
    // position: it is done once recorded.
    accepted: (awaited: Ids, position: number) =>
      view(
        "accepted",
        from(outstanding([kept], awaited))
          .where((call) => isNotNull(call.since))
          .semiJoin(bound(position), (call, { at }) => lte(call.since, at))
          .select((call) => ({ id: call.logicalCallId })),
      ),
    // The outstanding calls that these uses share.
    shared: (awaited: Ids, uses: View<{ readonly key: string }>) =>
      view(
        "shared",
        from(outstanding([kept], awaited))
          .semiJoin(relation("keys", Key, uses), (call, use) => eq(call.memoKey, use.key))
          .select((call) => ({ id: call.logicalCallId })),
      ),
    // The first stopped call that keeps these from finishing, if any.
    stopped: (waiting: Ids) => {
      const reached = relation("reached", Id, { seeds: waiting.source, edges: waits });

      return view(
        "stopped",
        from(unsettled)
          .where((call) => eq(call.status, "Stopped"))
          .semiJoin(reached, (call, { id }) => eq(call.logicalCallId, id))
          .orderBy((call) => [asc(call.sequence)])
          .limit(1)
          .select((call) => ({ id: call.logicalCallId })),
      );
    },
    // The parent's own ID, if a chain of requests leads from these children back to it.
    cycle: (parent: string, children: Ids) => {
      const reached = relation("reached", Id, { seeds: children.source, edges: requests });
      const origin = ids("origin", [parent]);

      return view(
        "cycle",
        from(reached)
          .semiJoin(origin, (call, { id }) => eq(call.id, id))
          .select((call) => call),
      );
    },
    // The suspended calls that wait for a child with no known result.
    abandoned: view(
      "abandoned",
      from(unsettled)
        .semiJoin(
          from(waits)
            .semiJoin(lost, (wait, { id }) => eq(wait.child, id))
            .select((wait) => wait),
          (call, wait) => eq(call.logicalCallId, wait.parent),
        )
        .select((call) => ({ functionId: call.functionId, memoKey: call.memoKey })),
    ),
    // The outcome of each distinct request that a call has made, in order.
    results: (parent: string) => {
      const origin = ids("origin", [parent]);

      const outcomes = from(calls)
        .where((call) => among(call.status._tag, "Succeeded", "Failed"))
        .select((call) => ({
          id: call.logicalCallId,
          status: expression(Schema.Json, { path: ["status"] }),
        }));

      return view(
        "results",
        from(dependencies)
          .semiJoin(origin, (edge, { id }) => eq(edge.parentLogicalCallId, id))
          .join(outcomes, (edge, call) => eq(edge.childLogicalCallId, call.id))
          .groupBy(({ left, right }) => ({ request: left.request, status: right.status }))
          .aggregate(({ left }) => ({ sequence: min(left.sequence) })),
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
  view(
    "outstanding",
    from(unsettledIn(works))
      .antiJoin(
        from(
          union(
            "idle",
            Id,
            works.map(({ idle }) => idle),
          ),
        )
          .antiJoin(awaited, (call, { id }) => eq(call.id, id))
          .select((call) => call),
        (call, { id }) => eq(call.logicalCallId, id),
      )
      .select((call) => call),
  );

// The attempts that can start once their time comes.
const startable = (works: readonly Kept[], awaited: Ids) =>
  view(
    "startable",
    from(outstanding(works, awaited))
      .where((call) => among(call.status, ...startableStatuses))
      .antiJoin(
        union(
          "blocked",
          Id,
          works.map(({ blocked }) => blocked),
        ),
        (call, { id }) => eq(call.logicalCallId, id),
      )
      .select((call) => ({
        ...call,
        attempt: add(call.attempt, when(eq(call.status, "Suspended"), 0).otherwise(1)),
      })),
  );

/**
 * The attempts that can start by now in several pipelines. `first` is the lowest
 * sequence number among those of the same function or outbox.
 */
export const queue = (works: readonly Kept[], awaited: Ids, now: number) =>
  view(
    "queue",
    from(startable(works, awaited))
      .extend((call) => ({
        first: min(call.sequence).over({ orderBy: call.sequence, partitionBy: call.lane }),
      }))
      .semiJoin(bound(now), (call, { at }) => lte(call.readyAt, at))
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
      })),
  );

/**
 * When the next attempt comes due. It counts calls that nothing needs, since looking for
 * work too early is harmless.
 */
export const next = (works: readonly Kept[], now: number) =>
  view(
    "next",
    from(unsettledIn(works))
      .semiJoin(bound(now), (call, { at }) => gt(call.readyAt, at))
      .aggregate((call) => ({ at: min(call.readyAt) })),
  );

export type Ready = Omit<typeof Call.Type, "lane" | "memoKey" | "since">;

/** The attempts among these that can still start under the same number. */
export const still = (work: Kept, awaited: Ids, attempts: readonly PhysicalCall.Attempt[]) => {
  const values = attempts.map(({ logicalCallId: id, attempt }) => ({ id, attempt }));
  const candidates = relation("attempts", Attempt, { schema: Attempt, values });
  return view(
    "still",
    from(candidates)
      .semiJoin(startable([work], awaited), (next, call) =>
        and(eq(next.id, call.logicalCallId), eq(next.attempt, call.attempt)),
      )
      .select((next) => next),
  );
};

/** How many requests a call has made. */
export function requested(dependencies: PipelinePlan["dependencies"], parent: string) {
  const origin = ids("origin", [parent]);

  return view(
    "requested",
    from(dependencies)
      .semiJoin(origin, (edge, { id }) => eq(edge.parentLogicalCallId, id))
      .aggregate(() => ({ requests: count() })),
  );
}

/** These calls to one function, numbered from 0 in the order given. */
export function members({ calls }: History, ids: readonly string[]) {
  const schema = Schema.Struct({ index: Schema.Int, id: Schema.String });
  const values = ids.map((id, index) => ({ index, id }));
  const members = relation("members", schema, { schema, values });

  return view(
    "calls",
    from(members)
      .join(calls, (member, call) => eq(member.id, call.logicalCallId))
      .select(({ left, right }) => ({ index: left.index, call: right })),
  );
}

/** The uses that a finite query still waits for, each with its call if one exists. */
export function pending({ view: usage }: Uses, { calls }: History, { settled }: Lookup) {
  const uses = relation(usage.id, usage.query.schema as Schema.Struct<UseFields>, usage);

  return view(
    "pending",
    from(uses)
      .antiJoin(settled, (use, done) => eq(use.key, done.key))
      .leftJoin(
        from(calls).select((call) => ({ key: call.memoKey, id: call.logicalCallId })),
        (use, call) => eq(use.key, call.key),
      )
      .select(({ left, right }) => ({ key: left.key, input: left.input, id: right.id })),
  );
}

type UseFields = {
  readonly [K in Exclude<keyof Use, "functionId">]: Schema.Schema<Use[K]>;
};

/** The physical calls that lost their reply channel: those running without a lease. */
export const interrupted = (
  { physicalCalls }: PipelinePlan,
  { running }: Work,
  leases: {
    kind: "table";
    id: string;
    schema: Schema.Struct<{ physicalCallId: typeof Schema.String }>;
  },
) =>
  view(
    "interrupted",
    from(physicalCalls)
      .semiJoin(running, (call, active) => eq(call.physicalCallId, active.id))
      .antiJoin(leases, (call, lease) => eq(call.physicalCallId, lease.physicalCallId))
      .select((call) => call),
  );

/** The calls a restart left between attempts, each with the end of its last physical call. */
export function recoverable({ calls, physicalCalls }: PipelinePlan, { unsettled }: Work) {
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

  return view(
    "recoverable",
    from(calls)
      .where((call) => among(call.status._tag, "Running", "Retrying", "Stopped"))
      .semiJoin(unsettled, (call, active) => eq(call.logicalCallId, active.logicalCallId))
      .antiJoin(running, (call, member) => eq(call.logicalCallId, member.id))
      .leftJoin(ended, (call, ending) => eq(call.logicalCallId, ending.id))
      .select(({ left, right }) => ({ call: left, status: right.status, result: right.result })),
  );
}
