import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";

import { physicalCallId } from "../execution/physicalCall.ts";
import * as Q from "../query/query.ts";
import type { Decision } from "./resource.ts";

type Input<D extends Q.Fields> = { request: Schema.Struct<D> };

export function policyTables<D extends Q.Fields>(key: string, request: Schema.Struct<D>) {
  const input = Schema.Struct({ request });

  const call = Schema.Struct({
    // Admission order across every pipeline that shares the engine.
    sequence: Schema.Int,
    physicalCallId,
    startedAt: Schema.Finite,
    members: Schema.Array(input),
  });

  const table = <F extends Q.Fields>(name: string, schema: Schema.Struct<F>) => {
    const id = `${key}/policy/${name}`;
    return { kind: "table", id, schema } as const;
  };

  return {
    batch: table("batch", input),
    queued: table("queued", input),
    running: table("running", call),
    physicalCalls: table("physicalCalls", call),
    clock: table("clock", Schema.Struct({ now: Schema.Finite })),
  } as const;
}

type Sources<D extends Q.Fields> = ReturnType<typeof policyTables<D>>;

type Check<F extends Q.Fields> = keyof F extends never
  ? never
  : {
      [K in keyof F]: K extends keyof Decision ? Schema.Schema<Required<Decision>[K]> : never;
    };

export const Build = Symbol.for("@tractorbeam/pipelines/Resource/Build");
export type Tables = Record<keyof Sources<{}>, { readonly id: string }>;

/** Rows for each table that a policy reads, with every column it declares. */
export type Rows = {
  readonly [K in keyof Tables]: Q.Source & {
    readonly schema: {
      readonly fields: Record<keyof Sources<{}>[K]["schema"]["fields"], Schema.Top>;
    };
  };
};

export interface Policy<D extends Q.Fields = {}> {
  readonly [Build]: (sources: Sources<D>) => readonly Q.Query<Q.Fields>[];
}

/** Build a single decision row once. The queue binds batch and clock at admission. */
export function policy<D extends Q.Fields = {}, F extends Q.Fields = Q.Fields>(
  build: (sources: Sources<D>) => Q.Query<F> & Q.Query<Check<NoInfer<F>>>,
): Policy<D> {
  return { [Build]: (sources) => [build(sources)] };
}

export function all<D extends Q.Fields = {}>(
  ...policies: readonly Policy<NoInfer<D>>[]
): Policy<D> {
  return { [Build]: (sources) => policies.flatMap((p) => p[Build](sources)) };
}

function checkLimit(limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError("Expected a positive integer limit");
  }
}

function windowMillis(window: Duration.Input) {
  const ms = Duration.toMillis(window);

  if (!Number.isFinite(ms) || ms <= 0) {
    throw new RangeError("Expected a positive finite window");
  }

  return ms;
}

export function maxConcurrency(limit: number): Policy {
  checkLimit(limit);
  return policy(({ running }) => {
    const occupancy = Q.from(running).aggregate(() => ({ slots: Q.count() }));
    return Q.from(occupancy).select((r) => ({ eligible: Q.lt(r.slots, limit) }));
  });
}

/** Sliding window of physical calls. A batch consumes one request. */
export function maxRequests(limit: number, window: Duration.Input): Policy {
  checkLimit(limit);
  const ms = windowMillis(window);
  return policy(({ physicalCalls, clock }) => {
    const recent = Q.from(physicalCalls)
      .crossJoin(clock)
      .where(({ left, right }) => Q.gt(left.startedAt, Q.sub(right.now, ms)))
      .aggregate(({ left }) => ({
        requests: Q.count(),
        first: Q.min(left.startedAt),
      }));

    // Empty unless the window is full.
    const full = Q.from(recent)
      .where((r) => Q.gt(r.requests, limit - 1))
      .aggregate((r) => ({ until: Q.min(Q.add(Q.coalesce(r.first, 0), ms)) }));

    return Q.from(full).select((r) => ({ readyAt: Q.ceil(Q.coalesce(r.until, 0)) }));
  });
}

type Selector<D extends Q.Fields, A> = (
  request: Q.Columns<string, Input<D>, string[]>["request"],
) => Q.Expression<A, string>;

/** Start full, replenishing `limit` tokens per window. Charge every input at admission. */
export function tokenBucket<D extends Q.Fields = {}>({
  limit,
  window,
  tokens,
}: {
  limit: number;
  window: Duration.Input;
  tokens: Selector<D, number>;
}): Policy<D> {
  checkLimit(limit);
  const ms = windowMillis(window);

  // The limit is at least 1, so this never falls back.
  const refillMs = <R extends string>(amount: Q.Expression<number, R>) =>
    Q.coalesce(Q.div(Q.mul(amount, ms), limit), 0);

  return policy(({ batch, physicalCalls }) => {
    const request = Q.from(batch).aggregate((c) => ({
      amount: Q.sum(tokens(c.request)),
      minimum: Q.min(tokens(c.request)),
    }));

    // No refill occurs between calls at the same instant. Sum their costs together
    // before computing each possible refill interval in reverse time order.
    const spending = Q.from(physicalCalls)
      .unnest((call) => ({ member: call.members }))
      .groupBy(({ startedAt }) => ({ startedAt }))
      .aggregate(({ member }) => ({ amount: Q.sum(tokens(member.request)) }));

    const suffixes = Q.from(spending).select((g) => ({
      at: g.startedAt,
      amount: Q.sum(g.amount).over({ orderBy: Q.mul(g.startedAt, -1) }),
    }));

    const refill = Q.from(suffixes).aggregate((s) => ({
      fullAt: Q.max(Q.add(s.at, refillMs(Q.coalesce(s.amount, 0)))),
    }));

    return Q.from(request)
      .crossJoin(refill)
      .select(({ left, right }) => {
        const amount = Q.coalesce(left.amount, 0);
        const minimum = Q.coalesce(left.minimum, 0);
        return {
          fits: Q.and(Q.lte(amount, limit), Q.eq(Q.greatest(minimum, 0), minimum)),
          readyAt: Q.ceil(Q.add(Q.sub(Q.coalesce(right.fullAt, 0), ms), refillMs(amount))),
        };
      });
  });
}

type Key = string | number | boolean;

export function fairShare<D extends Q.Fields = {}>(tenant: Selector<D, Key>): Policy<D> {
  // Admission order breaks ties between tenants served in the same millisecond.
  return policy(({ batch, physicalCalls }) => {
    const proposed = Q.from(batch)
      .select((c) => ({ tenant: tenant(c.request) }))
      .distinct();

    const tenants = Q.from(proposed).aggregate(() => ({ n: Q.count() }));

    const history = Q.from(physicalCalls)
      .unnest((call) => ({ member: call.members }))
      .select(({ member, sequence }) => ({ tenant: tenant(member.request), sequence }));

    const turns = Q.from(history)
      .whereExists(proposed, (a, c) => Q.eq(a.tenant, c.tenant))
      .aggregate((a) => ({ last: Q.max(a.sequence) }));

    return Q.from(tenants)
      .crossJoin(turns)
      .select(({ left, right }) => ({
        fits: Q.eq(left.n, 1),
        score: Q.mul(Q.coalesce(right.last, -1), -1),
      }));
  });
}

export function exclusive<D extends Q.Fields = {}>(key: Selector<D, Key>): Policy<D> {
  return policy(({ batch, running }) => {
    const proposed = Q.from(batch).select((c) => ({ key: key(c.request) }));

    const keys = Q.from(proposed).aggregate((c) => ({
      n: Q.count(),
      unique: Q.count(Q.distinct(c.key)),
    }));

    const held = Q.from(running)
      .unnest((call) => ({ member: call.members }))
      .select(({ member }) => ({ key: key(member.request) }));

    const conflicts = Q.from(proposed)
      .whereExists(held, (c, a) => Q.eq(c.key, a.key))
      .aggregate(() => ({ n: Q.count() }));

    return Q.from(keys)
      .crossJoin(conflicts)
      .select(({ left, right }) => ({
        fits: Q.eq(left.n, left.unique),
        eligible: Q.eq(right.n, 0),
      }));
  });
}

export function prefixAffinity<D extends Q.Fields = {}>(
  prefix: Selector<D, string>,
  window: Duration.Input,
): Policy<D> {
  const ms = windowMillis(window);
  return policy(({ batch, physicalCalls, clock }) => {
    const proposed = Q.from(batch).select((c) => ({ prefix: prefix(c.request) }));

    const warm = Q.from(physicalCalls)
      .crossJoin(clock)
      .where(({ left, right }) => Q.gt(left.startedAt, Q.sub(right.now, ms)))
      .unnest(({ left }) => ({ member: left.members }))
      .select(({ member }) => ({ prefix: prefix(member.request) }))
      .distinct();

    const hits = Q.from(proposed)
      .leftJoin(warm, (c, w) => Q.eq(c.prefix, w.prefix))
      .aggregate((r) => ({ n: Q.count(), warm: Q.count(r.right.prefix) }));

    return Q.from(hits).select((r) => ({ score: Q.coalesce(Q.div(r.warm, r.n), 0) }));
  });
}
