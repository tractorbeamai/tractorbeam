/** @stability unstable */
import { Requirements } from "@tractorbeam/sdk/Fn";
import { EngineError } from "@tractorbeam/sdk/PipelineEngine";
import type { Fields, Query } from "@tractorbeam/sdk/Query";
import type * as Resource from "@tractorbeam/sdk/Resource";
import * as Scheduler from "@tractorbeam/sdk/Scheduler";
import {
  Control,
  exitCodec,
  InvalidCompletion,
  type Procedure,
  project,
  StaleAssignment,
} from "@tractorbeam/sdk/WorkerProtocol";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Result from "effect/Result";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import * as Dispatch from "./internal/dispatch.ts";
import { evaluate } from "./internal/evaluate.ts";
import * as SnapshotEngine from "./internal/snapshotEngine.ts";
import * as Snapshots from "./internal/snapshots.ts";

export { Control };

type Input<R> = Rpc.Payload<R> extends { inputs: readonly (infer I)[] } ? I : never;
type Output<R> =
  Rpc.Success<R> extends readonly (infer O)[] ? Extract<O, Result.Result<unknown, unknown>> : never;
type Resources<R> = R extends { readonly resourceIds?: string }
  ? Extract<R["resourceIds"], string>
  : never;
type Demands = Arr.NonEmptyReadonlyArray<unknown>;
type Budget = {
  key: string;
  policy: Resource.Policy<unknown>;
  history: Array<{ grant: number; at: number; demand: unknown }>;
};
type Wave = {
  rpc: Procedure;
  attempt: number;
  timeoutMs: number;
  trace: { traceId: string; spanId: string; sampled: boolean } | undefined;
  phase: Phase;
  remaining: number;
  starts: { ids: readonly string[]; report: Dispatch.Started }[];
  results: Dispatch.Report[];
};
// A wave leaves Open when a worker rejects it or its submitter stops waiting.
// After that, no claim on it renews and none of its jobs is delivered again.
type Phase = Data.TaggedEnum<{
  Open: {};
  Rejected: { readonly cause: Rejection };
  Withdrawn: {};
}>;
const Phase = Data.taggedEnum<Phase>();
const isOpen = Phase.$is("Open");
type Rejection = Cause.Cause<Rpc.Error<Procedure> | Schema.SchemaError>;
type Item = Dispatch.Call & { index: number; demands: Map<Budget, unknown> };
type Job = { entry: Scheduler.Computation; owner: Wave; item: Item };
type Claim = {
  grant: number;
  owner: Wave;
  items: Arr.NonEmptyReadonlyArray<Item>;
  physicalCallId: string;
  startedAt: number;
  expires: number;
};

// One immutable read of usage for an entire selection, even if select suspends.
function snapshot(budgets: Iterable<Budget>, active: Iterable<Claim>, pending: Iterable<Job>) {
  const grants = new Set(Array.from(active, ({ grant }) => grant));
  const queued = Array.from(pending, ({ item }) => item);
  const readers = new Map<Budget, Resource.State<unknown>["read"]>();

  for (const budget of budgets) {
    const admitted = budget.history.slice();

    const sources = new Map<string, readonly unknown[]>([
      [`${budget.key}/active`, admitted.filter((row) => grants.has(row.grant))],
      [`${budget.key}/admitted`, admitted],
      [
        `${budget.key}/pending`,
        queued
          .filter((item) => item.demands.has(budget))
          .map((item) => ({ demand: item.demands.get(budget) })),
      ],
    ]);

    // Cache only within this revision. All candidates see the same committed
    // grants, and policy reads cannot dispatch a Fn to admit another Fn.
    const cache = new Map<Query<Fields>, readonly unknown[]>();

    readers.set(budget, <F extends Fields>(query: Query<F>) => {
      const cached = cache.get(query);

      if (cached) {
        return cached as readonly Schema.Struct.Type<F>[];
      }

      const result = evaluate(query, sources, () => {
        throw new Error("Resource queries cannot invoke functions");
      });

      const decode = query.schema.pipe(Schema.toType, Schema.Array, Schema.decodeUnknownSync);
      const rows = decode(result);
      cache.set(query, rows);
      return rows;
    });
  }

  return (items: Claim["items"], now: number) => {
    let eligible = true;
    let oversized = false;
    let preference = 0;
    let deadline = Infinity;
    const charges = new Map<Budget, Demands>();

    for (const budget of items[0].demands.keys()) {
      const demands = Arr.map(items, (item) => item.demands.get(budget));
      charges.set(budget, demands);

      const result = budget.policy({ read: readers.get(budget)!, now, demands });

      if (result.status === "impossible") {
        oversized = true;
      } else if (result.status === "waiting") {
        eligible = false;

        if (result.recheckAt !== undefined && result.recheckAt > now) {
          deadline = Math.min(deadline, result.recheckAt);
        }
      } else {
        preference += result.preference ?? 0;
      }
    }

    return { eligible: eligible && !oversized, oversized, preference, deadline, charges };
  };
}

// A single input that exceeds a permanent resource ceiling.
export class Unschedulable extends Schema.TaggedError<Unschedulable>(
  "@tractorbeam/engine/Assignments/Unschedulable",
)("Unschedulable", { tag: Schema.String, index: Schema.Int }) {}

const renewAfterMs = 10_000;
const lifetime = 3 * renewAfterMs;

// One trusted deployment, one JS runtime. Mutations between yields are atomic.
// TODO: Persist the claim, charges and receipt transactionally before acking.
// Retain receipts and usage only for the required retry and accounting windows.
export const makeMemory = Effect.fnUntraced(function* <R extends Procedure>(
  group: RpcGroup.RpcGroup<R>,
) {
  const scheduler = yield* Scheduler.Scheduler;
  const context = yield* Effect.context<Resources<R>>();
  const budgets = new Map<string, Budget>();

  for (const rpc of group.requests.values()) {
    const seen = new Set<string>();

    for (const { resource } of Context.get(rpc.annotations, Requirements).resources ?? []) {
      if (seen.has(resource.key)) {
        return yield* Effect.die("Duplicate resource requirement");
      }

      seen.add(resource.key);

      if (!budgets.has(resource.key)) {
        // RPC annotations erase the function-specific demand and service types.
        const policy = Context.getUnsafe(context, resource);

        budgets.set(resource.key, {
          key: resource.key,
          policy: policy as Resource.Policy<unknown>,
          history: [],
        });
      }
    }
  }

  const pending = new Map<number, Job>();
  const active = new Map<string, Claim>();
  const receipts = new Map<string, Schema.Json>();
  let next = 0;
  let changed = Deferred.makeUnsafe<void>();

  const wake = () => {
    const previous = changed;
    changed = Deferred.makeUnsafe();
    Deferred.doneUnsafe(previous, Effect.void);
  };

  const finish = (claim: Claim, completedAt: number, results?: Rpc.Success<Procedure>) => {
    const { owner, items, physicalCallId, startedAt } = claim;

    for (const [i, item] of items.entries()) {
      owner.results[item.index] = {
        physicalCallId,
        attempt: owner.attempt,
        startedAt,
        completedAt,
        reply: results?.[i],
      };
    }

    owner.remaining -= items.length;
  };

  // The first rejection wins. Its jobs leave the queue with it.
  const reject = (owner: Wave, cause: Rejection) => {
    if (!isOpen(owner.phase)) {
      return;
    }

    owner.phase = Phase.Rejected({ cause });

    for (const [id, job] of pending) {
      if (job.owner === owner) {
        pending.delete(id);
      }
    }
  };

  const expire = (now: number) => {
    let deadline = Infinity;

    for (const [token, claim] of active) {
      if (claim.expires <= now) {
        active.delete(token);
        finish(claim, claim.expires);
        wake();
      } else {
        deadline = Math.min(deadline, claim.expires);
      }
    }

    return deadline;
  };

  const wait = Effect.fnUntraced(function* (revision: Deferred.Deferred<void>, deadline: number) {
    const delay = deadline - (yield* Clock.currentTimeMillis);

    if (delay > 0) {
      const signal = Deferred.await(revision);
      yield* Number.isFinite(delay) ? Effect.timeoutOption(signal, delay) : signal;
    }
  });

  const acquire = Effect.fnUntraced(function* () {
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      let deadline = expire(now);
      const revision = changed;

      if (pending.size) {
        const jobs = new Map(pending);
        const entries = new Map(Array.from(jobs, ([id, job]) => [id, job.entry]));
        const check = snapshot(budgets.values(), active.values(), jobs.values());

        const batch = (call: Scheduler.PhysicalCall) => {
          Scheduler.validate(entries, call);
          return Arr.map(call.calls, (id) => jobs.get(id)!.item);
        };

        const selected = yield* scheduler.select({
          now,
          pending: Array.from(entries.values()),
          evaluate: (call) => {
            const facts = check(batch(call), now);
            deadline = Math.min(deadline, facts.deadline);
            return {
              eligible: facts.eligible,
              oversized: facts.oversized,
              preference: facts.preference,
            };
          },
        });

        if (revision !== changed) {
          continue;
        }

        if (selected) {
          const items = batch(selected);
          const { owner } = jobs.get(selected.calls[0])!;
          const physicalCallId = SecureRandom.uuidV4Unsafe();

          const encoded = yield* Effect.result(
            Schema.encodeEffect(Schema.toCodecJson(owner.rpc.payloadSchema))(
              Dispatch.payload(physicalCallId, items, owner.attempt),
            ),
          );

          if (Result.isFailure(encoded)) {
            reject(owner, Cause.fail(encoded.failure));
            wake();
            continue;
          }

          // The revision fences every queue mutation across async selection and
          // encoding. Time can change independently. Check it again at commit.
          const at = yield* Clock.currentTimeMillis;

          if (revision !== changed) {
            continue;
          }

          const facts = check(items, at);

          if (facts.eligible) {
            const token = SecureRandom.uuidV4Unsafe();

            for (const id of selected.calls) {
              pending.delete(id);
            }

            const grant = next++;

            owner.starts.push({
              ids: items.map((item) => item.logicalCallId),
              report: { physicalCallId, startedAt: at, attempt: owner.attempt },
            });

            active.set(token, {
              grant,
              items,
              owner,
              physicalCallId,
              startedAt: at,
              expires: at + Math.min(lifetime, owner.timeoutMs),
            });

            for (const [budget, demands] of facts.charges) {
              for (const demand of demands) {
                budget.history.push({ grant, at, demand });
              }
            }

            wake();
            return {
              token,
              renewAfterMs,
              tag: owner.rpc._tag,
              payload: encoded.success,
              ...owner.trace,
            };
          }

          // A time window may have closed during selection. Let another
          // eligible batch run instead of sleeping on this one's deadline.
          if (at !== now && check(items, now).eligible) {
            continue;
          }

          deadline = Math.min(deadline, facts.deadline);
        }
      }

      // Outside-TI: timers only supply new observations. A deadline never grants a slot.
      yield* wait(revision, deadline);
    }
  });

  const layer = Control.toLayer({
    Acquire: acquire,
    Renew: Effect.fnUntraced(function* ({ token }) {
      const now = yield* Clock.currentTimeMillis;
      const claim = active.get(token);

      if (!claim || !isOpen(claim.owner.phase) || claim.expires <= now) {
        return yield* StaleAssignment.make();
      }

      claim.expires = Math.min(now + lifetime, claim.startedAt + claim.owner.timeoutMs);
    }),
    Complete: Effect.fnUntraced(function* ({ token, exit }) {
      const claim = active.get(token);

      if (!claim) {
        if (receipts.has(token) && Equal.equals(receipts.get(token), exit)) {
          return;
        }

        return yield* StaleAssignment.make();
      }

      const { items, owner } = claim;

      const reply = yield* Schema.decodeEffect(exitCodec(owner.rpc))(exit).pipe(
        Effect.mapError((cause) => InvalidCompletion.make({ cause })),
      );

      if (Exit.isFailure(reply)) {
        if (reply.cause.reasons.length !== 1 || !Cause.isFailReason(reply.cause.reasons[0]!)) {
          return yield* InvalidCompletion.make();
        }
      } else if (reply.value.length !== items.length) {
        return yield* InvalidCompletion.make();
      }

      const now = yield* Clock.currentTimeMillis;

      // Decoding can suspend. Recheck authority and duplicate delivery here.
      if (receipts.has(token) && Equal.equals(receipts.get(token), exit)) {
        return;
      }

      if (active.get(token) !== claim || claim.expires <= now) {
        return yield* StaleAssignment.make();
      }

      active.delete(token);
      receipts.set(token, exit);

      if (Exit.isFailure(reply)) {
        reject(owner, reply.cause);
      } else {
        finish(claim, now, reply.value);
      }

      wake();
    }),
  });

  const submit = Effect.fn("Assignments.submit", { captureStackTrace: false })(function* (
    rpc: Procedure,
    calls: readonly Dispatch.Call[],
    attempt: number,
    started?: Dispatch.OnStart,
  ) {
    const { batch, resources, timeout } = Context.get(rpc.annotations, Requirements);
    const maxSize = batch?.maxSize ?? 1;

    if (!Number.isSafeInteger(maxSize) || maxSize < 1) {
      return yield* Effect.die("Invalid batch size");
    }

    const parent = yield* Effect.option(Effect.currentSpan);

    const trace = Option.getOrUndefined(
      Option.map(parent, ({ traceId, spanId, sampled }) => ({ traceId, spanId, sampled })),
    );

    const owner: Wave = {
      rpc,
      attempt,
      timeoutMs: Duration.toMillis(timeout ?? Duration.infinity),
      trace,
      phase: Phase.Open(),
      remaining: calls.length,
      starts: [],
      results: [],
    };

    const jobs: Job[] = [];
    const now = yield* Clock.currentTimeMillis;
    const wave = next;
    const check = snapshot(budgets.values(), active.values(), pending.values());

    for (const [index, call] of calls.entries()) {
      const { input } = call;
      const demands = new Map<Budget, unknown>();

      for (const { resource, fields } of resources ?? []) {
        demands.set(
          budgets.get(resource.key)!,
          Rec.map(fields, (field) => Reflect.get(input as object, field)),
        );
      }

      const entry = {
        id: next++,
        wave,
        maxSize,
        batchKey: batch?.key && project(input, batch.key),
      };

      const item = { ...call, index, demands };

      if (check([item], now).oversized) {
        return yield* Unschedulable.make({ tag: rpc._tag, index });
      }

      jobs.push({ entry, item, owner });
    }

    return yield* Effect.gen(function* () {
      for (const job of jobs) {
        pending.set(job.entry.id, job);
      }

      wake();

      // A lost worker may be the last one. Expiry cannot depend on another Acquire.
      while (true) {
        // Publish in the submitting engine's fiber. A grant and a reply can
        // arrive before it wakes, so consume starts before checking completion.
        if (started && owner.starts.length) {
          for (const { ids, report } of owner.starts.splice(0)) {
            yield* started(ids, report);
          }

          continue;
        }

        const currentTime = yield* Clock.currentTimeMillis;
        const deadline = expire(currentTime);

        if (Phase.$is("Rejected")(owner.phase)) {
          return yield* Effect.failCause(owner.phase.cause);
        }

        if (!owner.remaining) {
          return owner.results;
        }

        yield* wait(changed, deadline);
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          // Withdrawal cannot prove the remote handler stopped. Hold its slot
          // until completion or expiry, but never renew or redeliver that job.
          owner.phase = Phase.Withdrawn();

          for (const job of jobs) {
            pending.delete(job.entry.id);
          }

          wake();
        }),
      ),
    );
  });

  const run = <Tag extends Rpc.Tag<R>>(
    tag: Tag,
    inputs: readonly Input<Rpc.ExtractTag<R, NoInfer<Tag>>>[],
  ) =>
    Effect.gen(function* () {
      const calls = inputs.map((input) => ({ input, logicalCallId: SecureRandom.uuidV4Unsafe() }));
      const reports = yield* Dispatch.retry(group.requests.get(tag)!, calls, submit);

      const results: Output<Rpc.ExtractTag<R, Tag>>[] = [];

      for (const { reply } of reports) {
        if (reply?._tag === "Suspended") {
          return yield* EngineError.make({ cause: "Nested calls require a pipeline" });
        }

        if (reply === undefined) {
          return yield* new Cause.TimeoutError(`${tag} execution indeterminate`);
        }

        results.push(reply as Output<Rpc.ExtractTag<R, Tag>>);
      }

      return results;
    });

  const dispatch = Dispatch.from(
    group,
    (rpc, calls, attempt, started) => submit(rpc, calls, attempt, started).pipe(EngineError.refail),
    // Admit the whole wave together. Only Acquire knows the available capacity.
    (_, inputs) => Effect.succeed([{ calls: inputs.map((_, i) => i) }]),
  );

  const Engine = SnapshotEngine.layerWithDispatch(Effect.succeed(dispatch)).pipe(
    Layer.provide(Snapshots.layerMemory),
  );

  return { layer, run, engine: Engine };
});
