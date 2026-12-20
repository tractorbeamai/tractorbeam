import { Fn, Query, count, distinct, sum, max } from "@tractorbeam/sdk";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { Resources } from "../src/internal/fn.ts";
import * as Resource from "../src/internal/resource.ts";

// Every deployment slot shares this budget. A batch pays for one slot and
// the sum of its texts' estimated tokens before the worker receives it.
export const Inference = Resource.make("Inference", Schema.Struct({ tokens: Schema.Finite }));

const EmbedTrace = Fn.make("EmbedTrace", {
  input: Schema.Struct({ text: Schema.String, estimatedTokens: Schema.Finite }),
  output: Schema.Array(Schema.Finite),
});

export const EmbeddingsLive = EmbedTrace.toLayer({
  [Resources]: [Inference.require({ tokens: "estimatedTokens" })],
  batch: { maxSize: 32, maxWait: "100 millis" },
  run: (rows) => Effect.succeed(rows.map(({ text }) => Result.succeed([text.length]))),
});

const occupancy = Query.from(Inference.active).aggregate((a) => ({
  slots: count(distinct(a.grant)),
}));

export function concurrency(limit: number): Resource.Policy<typeof Inference.demand.Type> {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError("Invalid concurrency");
  }

  return ({ read }) =>
    read(occupancy)[0]!.slots < limit ? { status: "ready" } : { status: "waiting" };
}

const usage = Query.from(Inference.admitted)
  .groupBy((a) => ({ grant: a.grant, at: a.at }))
  .aggregate((a) => ({ tokens: sum(a.demand.tokens) }));

// The balance only changes at admissions. Project it forward to the observed
// clock without ticking a table, even when a full bucket sat idle for hours.
export function tokenBucket({
  capacity,
  refillMs,
}: {
  capacity: number;
  refillMs: number;
}): Resource.Policy<typeof Inference.demand.Type> {
  if (![capacity, refillMs].every((n) => Number.isFinite(n) && n > 0)) {
    throw new RangeError("Invalid token bucket");
  }

  return ({ read, demands, now }) => {
    let amount = 0;

    for (const { tokens } of demands) {
      if (!Number.isFinite(tokens) || tokens < 0) {
        throw new RangeError("Invalid token demand");
      }

      amount += tokens;
    }

    if (amount > capacity) {
      return { status: "impossible" };
    }

    let balance = capacity;
    let last = 0;

    const refill = (at: number) =>
      Math.min(capacity, balance + ((at - last) * capacity) / refillMs);

    for (const event of read(usage).toSorted((a, b) => a.grant - b.grant)) {
      balance = refill(event.at) - (event.tokens ?? 0);
      last = event.at;
    }

    const missing = amount - refill(now);

    if (missing <= 0) {
      return { status: "ready" };
    }

    return {
      status: "waiting",
      recheckAt: now + Math.max(1, Math.ceil((missing * refillMs) / capacity)),
    };
  };
}

export const InferenceLive = Inference.layer(
  Resource.all(concurrency(8), tokenBucket({ capacity: 100_000, refillMs: 60_000 })),
);

export const FairShare = Resource.make(
  "FairShare",
  Schema.Struct({ organizationId: Schema.String }),
);

const lastTurn = Query.from(FairShare.admitted)
  .groupBy((a) => ({ organization: a.demand.organizationId }))
  .aggregate((a) => ({ last: max(a.grant) }));

const backlogged = Query.from(FairShare.pending).aggregate((p) => ({
  tenants: count(distinct(p.demand.organizationId)),
}));

// Round robin by grant, not by tokens. Batch within a tenant so a large
// tenant cannot ride along on another tenant's turn.
export const FairShareLive = FairShare.layer(({ read, demands }) => {
  const tenant = demands[0].organizationId;

  if (demands.some((d) => d.organizationId !== tenant)) {
    return { status: "impossible" };
  }

  if (read(backlogged)[0]!.tenants < 2) {
    return { status: "ready" };
  }

  const last = read(lastTurn).find((r) => r.organization === tenant)?.last ?? -1;
  return { status: "ready", preference: -last };
});

export const DocumentLock = Resource.make(
  "DocumentLock",
  Schema.Struct({ documentId: Schema.String }),
);
const locked = Query.from(DocumentLock.active).select((a) => ({ id: a.demand.documentId }));
export const DocumentLockLive = DocumentLock.layer(({ read, demands }) => {
  const ids = new Set(demands.map((d) => d.documentId));

  if (ids.size !== demands.length) {
    return { status: "impossible" };
  }

  return read(locked).some((r) => ids.has(r.id)) ? { status: "waiting" } : { status: "ready" };
});

// Shared provider cache: a recent admission is a hint, never a guarantee
// that a particular worker has the prefix resident.
export const PromptCache = Resource.make("PromptCache", Schema.Struct({ prefix: Schema.String }));

const recent = Query.from(PromptCache.admitted)
  .groupBy((a) => ({ prefix: a.demand.prefix }))
  .aggregate((a) => ({ last: max(a.at) }));

export const PromptCacheLive = PromptCache.layer(({ read, demands, now }) => {
  const warm = new Set(
    read(recent)
      .filter((r) => r.last !== null && r.last > now - 60_000)
      .map((r) => r.prefix),
  );

  return {
    status: "ready",
    preference: demands.filter((d) => warm.has(d.prefix)).length / demands.length,
  };
});
