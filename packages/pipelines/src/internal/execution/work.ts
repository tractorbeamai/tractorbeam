import * as Schema from "effect/Schema";

import {
  add,
  and,
  asc,
  caseWhen,
  Change,
  count,
  desc,
  eq,
  expression,
  type Fields,
  from,
  gt,
  inArray,
  isNotNull,
  isSome,
  lte,
  min,
  or,
  sum,
  view,
  type Lookup,
  type Query,
  type View,
} from "../query/query.ts";
import type { History, PipelinePlan, Use, Uses } from "../registration/plan.ts";
import * as PhysicalCall from "./attempt.ts";
import { Status, Stored } from "./call.ts";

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
  ...Stored.fields,
  since: Schema.NullOr(Schema.Int),
  status: Schema.Literals(Object.keys(Status.cases) as (keyof typeof Status.cases)[]),
});

const Key = Schema.Struct({ key: Schema.String });

const At = Schema.Struct({ at: Schema.Finite });

const Attempt = Schema.Struct({ id: Schema.String, attempt: Schema.Int });

// How one attempt at a call ended.
const Ending = Schema.Struct({
  id: Schema.String,
  status: PhysicalCall.Stored.fields.status,
  result: PhysicalCall.Stored.fields.calls.value.fields.result,
  attempt: Schema.Int,
  // Its place among the ends of one attempt.
  order: Schema.Int,
});

/** One pipeline's work, as relations that the database derives. */
export type Work = Omit<ReturnType<typeof make>, "definitions">;

/**
 * Defines one pipeline's work. `definitions` lists the views behind it, each after
 * those it reads.
 */
export function make(
  { id: pipeline, name, logicalCalls, physicalCalls, dependencies, histories, order }: PipelinePlan,
  place: number,
) {
  const schema = Schema.Struct({ id: Schema.String, lane: Schema.String, outbox: Schema.Boolean });

  const values = Array.from(histories.values(), ({ id, outbox }) => ({
    id,
    lane: name("work", id),
    outbox,
  }));

  const procedures = { id: "procedures", schema, values };

  const running = view(
    name("work", "running"),
    from(physicalCalls)
      .where((call) => eq(call.status, "running"))
      .whereExists(procedures, (call, procedure) => eq(call.functionId, procedure.id))
      .select((call) => ({ id: call.physicalCallId })),
  );

  // The calls and deliveries without an outcome.
  const unsettled = view(
    name("work", "unsettled"),
    from(logicalCalls)
      .where((call) =>
        inArray(call.status._tag, ["Queued", "Running", "Retrying", "Suspended", "Stopped"]),
      )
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
    from(logicalCalls)
      .where((call) => eq(call.status._tag, "Indeterminate"))
      .select((call) => ({ id: call.logicalCallId })),
  );

  // What the unsettled calls have requested.
  const requests = view(
    name("work", "requests"),
    from(dependencies)
      .whereExists(unsettled, (edge, call) => eq(edge.parentLogicalCallId, call.logicalCallId))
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
    .whereExists(suspended, (edge, call) => eq(edge.parent, call.id))
    .distinctOn(
      (edge) => edge.parent,
      (edge) => [desc(edge.sequence)],
    )
    .select((edge) => ({ parent: edge.parent, physicalCallId: edge.physicalCallId }));

  // The children that each suspended call last asked for. Earlier results are
  // replayed but must not wake the parent again.
  const waits = view(
    "waits",
    from(requests)
      .whereExists(latest, (edge, last) =>
        and(eq(edge.parent, last.parent), eq(edge.physicalCallId, last.physicalCallId)),
      )
      .select((edge) => ({ parent: edge.parent, child: edge.child })),
  );

  // An outbox delivers in order, so it needs only its oldest unacknowledged
  // delivery, even one with no attempts left.
  const delivers = values.some(({ outbox }) => outbox);

  const oldest = view(
    delivers ? name("work", "oldest") : "oldest",
    from(logicalCalls)
      .whereExists(procedures, (call, procedure) =>
        and(eq(call.functionId, procedure.id), eq(procedure.outbox, true)),
      )
      .where((call) =>
        inArray(call.status._tag, [
          "Queued",
          "Running",
          "Retrying",
          "Suspended",
          "Stopped",
          "Failed",
          "Indeterminate",
        ]),
      )
      .distinctOn(
        (call) => call.functionId,
        (call) => [asc(call.sequence)],
      )
      .select((call) => ({ id: call.logicalCallId })),
  );

  const answered = from(waits)
    .whereNotExists(unsettled, (wait, call) => eq(wait.child, call.logicalCallId))
    .select((wait) => ({ id: wait.parent }));

  // The suspended calls that no answer has reached yet.
  const blocked = view(
    name("work", "blocked"),
    from(suspended)
      .whereNotExists(answered, (call, { id }) => eq(call.id, id))
      .select((call) => call),
  );

  const demanded = {
    id: "demanded",
    schema: Key,
    unionAll: order.flatMap(({ levels }) => levels.flat().map(({ view }) => view)),
  };

  // The queued calls that nothing in the pipeline needs. None of them starts, and no
  // insert waits for one. A call that has started runs to its end.
  const idle = view(
    name("work", "idle"),
    from(unsettled)
      .where((call) => eq(call.status, "Queued"))
      .whereNotExists(demanded, (call, use) => eq(call.memoKey, use.key))
      .whereNotExists(requests, (call, edge) => eq(call.logicalCallId, edge.child))
      .whereNotExists(oldest, (call, { id }) => eq(call.logicalCallId, id))
      .select((call) => ({ id: call.logicalCallId })),
  );

  return {
    // Each comes after those it reads.
    definitions: [
      running,
      unsettled,
      requests,
      ...(delivers ? [oldest] : []),
      blocked,
      idle,
    ] as readonly View<unknown>[],
    running,
    unsettled,
    idle,
    blocked,
    // The calls that the inputs through a position still wait for. A delivery has no
    // position: it is done once recorded.
    accepted: (awaited: Iterable<string>, position: number) =>
      view(
        "accepted",
        from({ kind: "view", id: "unsettled", schema: Call, source: unsettled })
          .whereNotExists(
            from(idle)
              .whereNotExists(
                { id: "awaited", schema: Id, values: Array.from(awaited, (id) => ({ id })) },
                (call, { id }) => eq(call.id, id),
              )
              .select((call) => call),
            (call, { id }) => eq(call.logicalCallId, id),
          )
          .where((call) => isNotNull(call.since))
          .whereExists({ id: "position", schema: At, values: [{ at: position }] }, (call, { at }) =>
            lte(call.since, at),
          )
          .select((call) => ({ id: call.logicalCallId })),
      ),
    // The outstanding calls that these uses share.
    shared: (awaited: Iterable<string>, uses: View<{ readonly key: string }>) =>
      view(
        "shared",
        from(unsettled)
          .whereNotExists(
            from(idle)
              .whereNotExists(
                { id: "awaited", schema: Id, values: Array.from(awaited, (id) => ({ id })) },
                (call, { id }) => eq(call.id, id),
              )
              .select((call) => call),
            (call, { id }) => eq(call.logicalCallId, id),
          )
          .whereExists({ kind: "view", id: "keys", schema: Key, source: uses }, (call, use) =>
            eq(call.memoKey, use.key),
          )
          .select((call) => ({ id: call.logicalCallId })),
      ),
    // The first stopped call that keeps these from finishing, if any.
    stopped: (waiting: readonly string[]) => {
      const reached = {
        id: "reached",
        schema: Id,
        withRecursive: {
          from: { schema: Id, values: waiting.map((id) => ({ id })) },
          join: waits,
        },
      };

      return view(
        "stopped",
        from(unsettled)
          .where((call) => eq(call.status, "Stopped"))
          .whereExists(reached, (call, { id }) => eq(call.logicalCallId, id))
          .orderBy((call) => [asc(call.sequence)])
          .limit(1)
          .select((call) => ({ id: call.logicalCallId })),
      );
    },
    // The parent's own ID, if a chain of requests leads from these children back to it.
    cycle: (parent: string, children: readonly string[]) => {
      const reached = {
        id: "reached",
        schema: Id,
        withRecursive: {
          from: { schema: Id, values: children.map((id) => ({ id })) },
          join: requests,
        },
      };

      const origin = { id: "origin", schema: Id, values: [{ id: parent }] };

      return view(
        "cycle",
        from(reached)
          .whereExists(origin, (call, { id }) => eq(call.id, id))
          .select((call) => call),
      );
    },
    // The suspended calls that wait for a child with no known result, and their parents.
    abandoned: view(
      "abandoned",
      from(unsettled)
        .whereExists(
          {
            id: "reached",
            schema: Id,
            withRecursive: {
              from: lost,
              join: view(
                "waiters",
                from(waits).select((wait) => ({ parent: wait.child, child: wait.parent })),
              ),
            },
          },
          (call, { id }) => eq(call.logicalCallId, id),
        )
        .select((call) => ({
          functionId: call.functionId,
          logicalCallId: call.logicalCallId,
          attempt: call.attempt,
          readyAt: call.readyAt,
          since: call.since,
        })),
    ),
    // The outcome of each distinct request that a call has made, in order.
    results: (parent: string) => {
      const origin = { id: "origin", schema: Id, values: [{ id: parent }] };

      const outcomes = from(logicalCalls)
        .where((call) => inArray(call.status._tag, ["Succeeded", "Failed"]))
        .select((call) => ({
          id: call.logicalCallId,
          status: expression(Schema.Json, { path: ["status"] }),
        }));

      return view(
        "results",
        from(dependencies)
          .whereExists(origin, (edge, { id }) => eq(edge.parentLogicalCallId, id))
          .join(outcomes, (edge, call) => eq(edge.childLogicalCallId, call.id))
          .groupBy(({ left, right }) => ({ request: left.request, status: right.status }))
          .aggregate(({ left }) => ({ sequence: min(left.sequence) })),
      );
    },
  };
}

type Kept = Pick<Work, "unsettled" | "idle" | "blocked">;

/**
 * The attempts that can start by now in several pipelines. `first` is the lowest
 * sequence number among those of the same function or outbox. `awaited` names the calls
 * that running finite queries wait for.
 */
export function queue(works: readonly Kept[], awaited: Iterable<string>, now: number) {
  const unsettled = {
    id: "unsettled",
    schema: Call,
    unionAll: works.map(({ unsettled }) => unsettled),
  };

  const idle = { id: "idle", schema: Id, unionAll: works.map(({ idle }) => idle) };

  const blocked = { id: "blocked", schema: Id, unionAll: works.map(({ blocked }) => blocked) };

  const fresh = from(unsettled)
    .where((call) => inArray(call.status, ["Queued", "Retrying"]))
    .select((call) => ({ ...call, attempt: add(call.attempt, 1) }));

  // A suspended attempt runs again under the same number.
  const resumed = from(unsettled)
    .where((call) => eq(call.status, "Suspended"))
    .select((call) => call);

  // `first` also counts the calls that aren't due yet.
  const startable = from({ id: "startable", schema: Call, unionAll: [fresh, resumed] })
    .whereNotExists(
      from(idle)
        .whereNotExists(
          { id: "awaited", schema: Id, values: Array.from(awaited, (id) => ({ id })) },
          (call, { id }) => eq(call.id, id),
        )
        .select((call) => call),
      (call, { id }) => eq(call.logicalCallId, id),
    )
    .whereNotExists(blocked, (call, { id }) => eq(call.logicalCallId, id))
    .select((call) => ({
      ...call,
      first: min(call.sequence).over({ orderBy: call.sequence, partitionBy: call.lane }),
    }));

  return view(
    "queue",
    from(startable)
      .whereExists({ id: "now", schema: At, values: [{ at: now }] }, (call, { at }) =>
        lte(call.readyAt, at),
      )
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
}

/**
 * When the next attempt comes due. It counts calls that nothing needs, since looking for
 * work too early is harmless.
 */
export function next(works: readonly Kept[], now: number) {
  const unsettled = {
    id: "unsettled",
    schema: Call,
    unionAll: works.map(({ unsettled }) => unsettled),
  };

  return view(
    "next",
    from(unsettled)
      .whereExists({ id: "now", schema: At, values: [{ at: now }] }, (call, { at }) =>
        gt(call.readyAt, at),
      )
      .aggregate((call) => ({ at: min(call.readyAt) })),
  );
}

export type Ready = Omit<typeof Call.Type, "lane" | "memoKey" | "since">;

/** The attempts among these that can still start under the same number. */
export function still(
  { unsettled, idle, blocked }: Kept,
  awaited: Iterable<string>,
  attempts: readonly PhysicalCall.Attempt[],
) {
  const values = attempts.map(({ logicalCallId: id, attempt }) => ({ id, attempt }));
  const candidates = { id: "attempts", schema: Attempt, values };

  const fresh = from(unsettled)
    .where((call) => inArray(call.status, ["Queued", "Retrying"]))
    .select((call) => ({ id: call.logicalCallId, attempt: add(call.attempt, 1) }));

  // A suspended attempt runs again under the same number.
  const resumed = from(unsettled)
    .where((call) => eq(call.status, "Suspended"))
    .select((call) => ({ id: call.logicalCallId, attempt: call.attempt }));

  const startable = from({ id: "startable", schema: Attempt, unionAll: [fresh, resumed] })
    .whereNotExists(
      from(idle)
        .whereNotExists(
          { id: "awaited", schema: Id, values: Array.from(awaited, (id) => ({ id })) },
          (call, { id }) => eq(call.id, id),
        )
        .select((call) => call),
      (call, { id }) => eq(call.id, id),
    )
    .whereNotExists(blocked, (call, { id }) => eq(call.id, id))
    .select((call) => call);

  return view(
    "still",
    from(candidates)
      .whereExists(startable, (next, call) =>
        and(eq(next.id, call.id), eq(next.attempt, call.attempt)),
      )
      .select((next) => next),
  );
}

/** How many requests a call has made. */
export function requested(dependencies: PipelinePlan["dependencies"], parent: string) {
  const origin = { id: "origin", schema: Id, values: [{ id: parent }] };

  return view(
    "requested",
    from(dependencies)
      .whereExists(origin, (edge, { id }) => eq(edge.parentLogicalCallId, id))
      .aggregate(() => ({ requests: count() })),
  );
}

/** These calls to one function, numbered from 0 in the order given. */
export function members({ logicalCalls }: History, ids: readonly string[]) {
  const schema = Schema.Struct({ index: Schema.Int, id: Schema.String });
  const values = ids.map((id, index) => ({ index, id }));
  const members = { id: "members", schema, values };

  return view(
    "logicalCalls",
    from(members)
      .join(logicalCalls, (member, call) => eq(member.id, call.logicalCallId))
      .select(({ left, right }) => ({ index: left.index, call: right })),
  );
}

/** The uses that a finite query still waits for, each with its call if one exists. */
export function pending({ view: usage }: Uses, { logicalCalls }: History, { settled }: Lookup) {
  const schema = usage.query.schema as Schema.Struct<UseFields>;

  return view(
    "pending",
    from({ kind: "view", id: usage.id, schema, source: usage })
      .whereNotExists(settled, (use, done) => eq(use.key, done.key))
      .leftJoin(
        from(logicalCalls).select((call) => ({ key: call.memoKey, id: call.logicalCallId })),
        (use, call) => eq(use.key, call.key),
      )
      .select(({ left, right }) => ({ key: left.key, input: left.input, id: right.id })),
  );
}

/** The uses that have no call yet. */
export function uncalled({ view: usage }: Uses, { calls }: Pick<PipelinePlan, "calls">) {
  const schema = usage.query.schema as Schema.Struct<UseFields>;

  return view(
    "uncalled",
    from({ kind: "view", id: usage.id, schema, source: usage })
      .whereNotExists(calls, (use, call) => eq(use.key, call.memoKey))
      .select((use) => ({ key: use.key, input: use.input })),
  );
}

/**
 * How these rows of an outbox's query differ from what its deliveries, sent or not, add
 * up to. `copies` is negative for a row to remove.
 */
export function undelivered(
  { id }: History,
  { calls }: Pick<PipelinePlan, "calls">,
  { schema }: Query<Fields>,
  rows: readonly unknown[],
) {
  // The database writes a bound row exactly as it writes a delivered one, so equal rows
  // have equal JSON. A delivered row can have the columns of an earlier query.
  const Bound = Schema.Struct({ row: Schema.toType(schema), copies: Schema.Int });
  const bound = { id: "bound", schema: Bound, values: rows.map((row) => ({ row, copies: 1 })) };

  const current = from(bound).select(({ copies }) => ({
    row: expression(Schema.Json, { path: ["row"] }),
    copies,
  }));

  const delivered = from(calls)
    .where((call) => eq(call.functionId, id))
    .unnest(() => ({
      change: expression(Schema.Json.pipe(Change, Schema.Array), { path: ["input", "changes"] }),
    }))
    .select(({ change }) => ({
      row: expression(Schema.Json, { path: ["change", "row"] }),
      copies: caseWhen(eq(change._tag, "Insert"), -1).else(1),
    }));

  const Copies = Schema.Struct({ row: Schema.Json, copies: Schema.Int });

  const counted = from({ id: "both", schema: Copies, unionAll: [current, delivered] })
    .groupBy((change) => ({ row: change.row }))
    .aggregate((change) => ({ copies: sum(change.copies) }));

  return view(
    "undelivered",
    from(counted)
      .where((change) => eq(eq(change.copies, 0), false))
      .select((change) => change),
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
    schema: Schema.Struct<{ physicalCallId: typeof PhysicalCall.physicalCallId }>;
  },
) =>
  view(
    "interrupted",
    from(physicalCalls)
      .whereExists(running, (call, active) => eq(call.physicalCallId, active.id))
      .whereNotExists(leases, (call, lease) => eq(call.physicalCallId, lease.physicalCallId))
      .select((call) => call),
  );

/** The calls that a restart decides again, each with the end of its last physical call. */
export function recoverable({ logicalCalls, physicalCalls }: PipelinePlan, { unsettled }: Work) {
  // An answer, or the loss of one, ends an attempt.
  const ended = from(physicalCalls)
    .unnest(() => ({
      member: expression(Schema.Array(PhysicalCall.Stored.fields.calls.value), { path: ["calls"] }),
    }))
    .where((call) => or(eq(call.status, "indeterminate"), isSome(call.member.result)))
    .select(({ member, status }) => ({
      id: member.logicalCallId,
      status,
      result: member.result,
      attempt: member.attempt,
      order: expression(Schema.Int, { literal: 1 }),
    }));

  // A suspended attempt runs again under the same number, so its end came later. It can
  // suspend several times.
  const suspended = from(physicalCalls)
    .unnest(() => ({
      member: expression(Schema.Array(PhysicalCall.Stored.fields.calls.value), { path: ["calls"] }),
    }))
    .where((call) => and(eq(call.status, "completed"), eq(isSome(call.member.result), false)))
    .select(({ member, status }) => ({
      id: member.logicalCallId,
      status,
      result: member.result,
      attempt: member.attempt,
      order: expression(Schema.Int, { literal: 0 }),
    }))
    .distinct();

  const endings = { id: "endings", schema: Ending, unionAll: [ended, suspended] };

  const last = from(endings)
    .distinctOn(
      (ending) => ending.id,
      (ending) => [desc(ending.attempt), desc(ending.order)],
    )
    .select((ending) => ending);

  return view(
    "recoverable",
    from(logicalCalls)
      .where((call) => inArray(call.status._tag, ["Retrying", "Stopped"]))
      .whereExists(unsettled, (call, active) => eq(call.logicalCallId, active.logicalCallId))
      .leftJoin(last, (call, ending) => eq(call.logicalCallId, ending.id))
      .select(({ left, right }) => ({ ...left, ended: right.status, result: right.result })),
  );
}
