import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";

import * as Q from "./query.ts";
import type { Decision } from "./resource.ts";

type Input<D extends Q.Fields> = { demand: Schema.Struct<D> };
type Grant<D extends Q.Fields> = Input<D> & { grant: Schema.Int; at: Schema.Finite };
type Table<F extends Q.Fields> = {
  readonly kind: "table";
  readonly id: string;
  readonly schema: Schema.Struct<F>;
};
type Sources<D extends Q.Fields> = {
  readonly candidate: Table<Input<D>>;
  readonly clock: Table<{ now: Schema.Finite }>;
  readonly pending: Table<Input<D>>;
  readonly active: Table<Grant<D>>;
  readonly admitted: Table<Grant<D>>;
};

type Check<F extends Q.Fields> = keyof F extends never
  ? never
  : {
      [K in keyof F]: K extends keyof Decision ? Schema.Schema<Required<Decision>[K]> : never;
    };

export const Build = Symbol.for("@tractorbeam/sdk/Resource/Build");
export type Tables = Record<keyof Sources<{}>, { readonly id: string }>;
export interface Policy<in D extends Q.Fields = {}> {
  readonly [Build]: (fields: D, tables: Tables) => readonly Q.Query<Q.Fields>[];
}

function source<F extends Q.Fields>({ id }: { id: string }, schema: Schema.Struct<F>): Table<F> {
  return { kind: "table", id, schema };
}

/** Build a single decision row once. The queue binds candidate and clock at admission. */
export function policy<D extends Q.Fields = {}, F extends Q.Fields = Q.Fields>(
  build: (sources: Sources<D>) => Q.Query<F> & Q.Query<Check<NoInfer<F>>>,
): Policy<D> {
  return {
    [Build]: (fields, tables) => {
      const demand = Schema.Struct(fields);
      const input = Schema.Struct({ demand });
      const grant = Schema.Struct({ grant: Schema.Int, at: Schema.Finite, demand });
      return [
        build({
          active: source(tables.active, grant),
          admitted: source(tables.admitted, grant),
          pending: source(tables.pending, input),
          candidate: source(tables.candidate, input),
          clock: source(tables.clock, Schema.Struct({ now: Schema.Finite })),
        }),
      ];
    },
  };
}

export function all<D extends Q.Fields = {}>(
  ...policies: readonly Policy<NoInfer<D>>[]
): Policy<D> {
  return { [Build]: (fields, tables) => policies.flatMap((p) => p[Build](fields, tables)) };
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
  return policy(({ active }) => {
    const occupancy = Q.from(active).aggregate((a) => ({ slots: Q.count(Q.distinct(a.grant)) }));
    return Q.from(occupancy).select((r) => ({ eligible: Q.lt(r.slots, limit) }));
  });
}

/** Sliding window of physical grants. A batch consumes one request. */
export function maxRequests(limit: number, window: Duration.Input): Policy {
  checkLimit(limit);
  const ms = windowMillis(window);
  return policy(({ admitted, clock }) => {
    const recent = Q.from(admitted)
      .crossJoin(clock)
      .where(({ left, right }) => Q.gt(left.at, Q.sub(right.now, ms)))
      .aggregate(({ left }) => ({
        requests: Q.count(Q.distinct(left.grant)),
        first: Q.min(left.at),
      }));

    return Q.from(recent).select((r) => ({
      readyAt: Q.when(Q.lt(r.requests, limit), 0).otherwise(
        Q.ceil(Q.add(Q.coalesce(r.first, 0), ms)),
      ),
    }));
  });
}

type Selector<D extends Q.Fields, A> = (
  demand: Q.Columns<string, Input<D>>["demand"],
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
  return policy(({ candidate, admitted }) => {
    const request = Q.from(candidate).aggregate((c) => ({
      amount: Q.sum(tokens(c.demand)),
      minimum: Q.min(tokens(c.demand)),
    }));

    const grants = Q.from(admitted)
      .groupBy((a) => ({ grant: a.grant, at: a.at }))
      .aggregate((a) => ({ amount: Q.sum(tokens(a.demand)) }));

    // Each grant starts a possible refill interval. The latest end wins, so idle
    // time cannot accumulate more than a full bucket. Group before ordering.
    const suffixes = Q.from(grants).select((g) => ({
      at: g.at,
      amount: Q.sum(g.amount).over({ orderBy: Q.mul(g.grant, -1) }),
    }));

    const refill = Q.from(suffixes).aggregate((s) => ({
      fullAt: Q.max(Q.add(s.at, Q.div(Q.mul(Q.coalesce(s.amount, 0), ms), limit))),
    }));

    return Q.from(request)
      .crossJoin(refill)
      .select(({ left, right }) => {
        const amount = Q.coalesce(left.amount, 0);
        const minimum = Q.coalesce(left.minimum, 0);
        const refillMs = Q.div(Q.mul(amount, ms), limit);
        return {
          fits: Q.and(Q.lte(amount, limit), Q.eq(Q.greatest(minimum, 0), minimum)),
          readyAt: Q.ceil(Q.add(Q.sub(Q.coalesce(right.fullAt, 0), ms), refillMs)),
        };
      });
  });
}

type Key = string | number | boolean;

export function fairShare<D extends Q.Fields = {}>(tenant: Selector<D, Key>): Policy<D> {
  return policy(({ candidate, admitted }) => {
    const proposed = Q.from(candidate)
      .select((c) => ({ tenant: tenant(c.demand) }))
      .distinct();

    const tenants = Q.from(proposed).aggregate(() => ({ n: Q.count() }));
    const history = Q.from(admitted).select((a) => ({ tenant: tenant(a.demand), grant: a.grant }));

    const turns = Q.from(history)
      .semiJoin(proposed, (a, c) => Q.eq(a.tenant, c.tenant))
      .aggregate((a) => ({ last: Q.max(a.grant) }));

    return Q.from(tenants)
      .crossJoin(turns)
      .select(({ left, right }) => ({
        fits: Q.eq(left.n, 1),
        score: Q.mul(Q.coalesce(right.last, -1), -1),
      }));
  });
}

export function exclusive<D extends Q.Fields = {}>(key: Selector<D, Key>): Policy<D> {
  return policy(({ candidate, active }) => {
    const proposed = Q.from(candidate).select((c) => ({ key: key(c.demand) }));

    const keys = Q.from(proposed).aggregate((c) => ({
      n: Q.count(),
      unique: Q.count(Q.distinct(c.key)),
    }));

    const held = Q.from(active).select((a) => ({ key: key(a.demand) }));

    const conflicts = Q.from(proposed)
      .semiJoin(held, (c, a) => Q.eq(c.key, a.key))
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
  return policy(({ candidate, admitted, clock }) => {
    const proposed = Q.from(candidate).select((c) => ({ prefix: prefix(c.demand) }));
    const history = Q.from(admitted).select((a) => ({ prefix: prefix(a.demand), at: a.at }));

    const warm = Q.from(history)
      .crossJoin(clock)
      .where(({ left, right }) => Q.gt(left.at, Q.sub(right.now, ms)))
      .select(({ left }) => ({ prefix: left.prefix }))
      .distinct();

    const hits = Q.from(proposed)
      .leftJoin(warm, (c, w) => Q.eq(c.prefix, w.prefix))
      .aggregate((r) => ({ n: Q.count(), warm: Q.count(r.right.prefix) }));

    return Q.from(hits).select((r) => ({ score: Q.div(r.warm, r.n) }));
  });
}
