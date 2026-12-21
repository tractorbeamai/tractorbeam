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
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as Journal from "./assignmentStorage.ts";
import * as Dispatch from "./dispatch.ts";
import { evaluate } from "./evaluate.ts";
import { Event, type PhysicalCall } from "./execution.ts";
import { Requirements } from "./fn.ts";
import { EngineError } from "./pipelineEngine.ts";
import { Resources } from "./procedure.ts";
import type { Fields, Query } from "./query.ts";
import * as Resource from "./resource.ts";
import * as Scheduler from "./scheduler.ts";
import type { Storage } from "./storage.ts";
import { project } from "./value.ts";
import { Rpcs, type Worker } from "./worker.ts";
import {
  Control,
  exitCodec,
  InvalidCompletion,
  type Procedure,
  StaleAssignment,
} from "./workerProtocol.ts";

export { Control };

type Input<R> = Rpc.Payload<R> extends { inputs: readonly (infer I)[] } ? I : never;
type Output<R> =
  Rpc.Success<R> extends readonly (infer O)[] ? Extract<O, Result.Result<unknown, unknown>> : never;
type Budget = {
  tables: Resource.Requirement<never>["tables"];
  table: ReturnType<typeof Journal.charges>;
  history: Journal.Charge[];
};
export type Progress = (
  reports: readonly Dispatch.Update[],
  write: Journal.Write,
  failure?: Cause.Cause<EngineError>,
) => Effect.Effect<void, EngineError>;
type Target = { pipeline: string; progress: Progress; policy: Dispatch.Policy };
type Wave = {
  rpc: Procedure;
  demands: Map<Budget, Resource.Demand>;
  timeoutMs: number;
  parent: { traceId: string; spanId: string; sampled: boolean } | undefined;
  phase: Phase;
  remaining: number;
  target?: Target;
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
type Rejection = Cause.Cause<Rpc.Error<Procedure> | Schema.SchemaError | EngineError>;
type Item = Dispatch.Call & { index: number };
type Job = { entry: Scheduler.Computation; owner: Wave; item: Item };
type Claim = {
  grant: number;
  owner: Pick<Wave, "rpc" | "target" | "phase" | "remaining" | "results" | "timeoutMs">;
  items: Arr.NonEmptyReadonlyArray<Pick<Item, "logicalCallId" | "attempt" | "index">>;
  physicalCallId: string;
  startedAt: number;
  expires: number;
};

// One immutable read of usage for an entire selection, even if select suspends.
function snapshot(
  budgets: Iterable<Budget>,
  active: Iterable<{ physicalCallId: string }>,
  pending: Iterable<Job>,
) {
  const grants = new Set(Array.from(active, ({ physicalCallId }) => physicalCallId));
  const queued = Array.from(pending);

  const readers = new Map<
    Budget,
    (demand: Resource.Demand, items: readonly Item[], now: number) => Resource.Decision[]
  >();

  for (const budget of budgets) {
    const admitted = budget.history.slice();

    const sources = new Map<string, readonly unknown[]>([
      [budget.tables.active.id, admitted.filter((row) => grants.has(row.physicalCallId))],
      [budget.tables.admitted.id, admitted],
      [
        budget.tables.pending.id,
        queued
          .filter(({ owner }) => owner.demands.has(budget))
          .map(({ owner, item }) => ({ demand: owner.demands.get(budget)!.rows[item.index] })),
      ],
    ]);

    // FIFO can shrink a batch in place. Only plans independent of both the
    // proposed rows and the commit clock can share results for this revision.
    const cache = new Map<Query<Fields>, Resource.Decision>();

    readers.set(budget, ({ rows, plans }, items, now) => {
      sources.set(
        budget.tables.candidate.id,
        items.map(({ index }) => ({ demand: rows[index] })),
      );

      sources.set(budget.tables.clock.id, [{ now }]);
      return plans.map(({ query, shared }) => {
        const cached = cache.get(query);

        if (cached) {
          return cached;
        }

        const result = evaluate(query, sources, () => {
          throw new Error("Resource queries cannot invoke functions");
        });

        const decision = result[0];

        if (result.length !== 1 || !Resource.isDecision(decision)) {
          throw new Error("A resource policy must return exactly one valid decision");
        }

        if (shared) {
          cache.set(query, decision);
        }

        return decision;
      });
    });
  }

  return ({ owner, items }: { owner: Wave; items: readonly Item[] }, now: number) =>
    Resource.combine(
      owner.demands
        .entries()
        .flatMap(([budget, demand]) => readers.get(budget)!(demand, items, now)),
      now,
    );
}

// Only a waiting evaluation asks for another observation.
const recheckAt = (evaluation: Resource.Evaluation) =>
  evaluation.status === "waiting" ? (evaluation.recheckAt ?? Infinity) : Infinity;

// A single input that exceeds a permanent resource ceiling.
export class Unschedulable extends Schema.TaggedError<Unschedulable>(
  "@tractorbeam/sdk/internal/assignments/Unschedulable",
)("Unschedulable", { tag: Schema.String, index: Schema.Int }) {}

const renewAfterMs = 10_000;
const lifetime = 3 * renewAfterMs;

// One writer per engine, shared by every registered pipeline and worker slot.
export const makeMemory = Effect.fnUntraced(function* <R extends Procedure, Id extends string>({
  [Rpcs]: group,
  [Resources]: resources,
}: Pick<Worker<R, never, never, Id>, typeof Rpcs | typeof Resources>) {
  const scheduler = yield* Scheduler.Scheduler;

  const requirements = new Map<
    string,
    Map<Budget, Effect.Success<Resource.Requirement<never>["prepare"]>>
  >();

  const budgets = new Map<string, Budget>();

  for (const [tag, declarations] of resources) {
    const checks = new Map<Budget, Effect.Success<Resource.Requirement<never>["prepare"]>>();

    for (const { key, tables, prepare, schema } of declarations) {
      const check = yield* prepare;
      let budget = budgets.get(key);

      if (!budget) {
        budget = { tables, history: [], table: Journal.charges(key, schema) };
        budgets.set(key, budget);
      }

      if (checks.has(budget)) {
        return yield* Effect.die(`Duplicate resource requirement: ${key}`);
      }

      checks.set(budget, check);
    }

    requirements.set(tag, checks);
  }

  const pending = new Map<number, Job>();
  const writer = yield* Semaphore.make(1);

  const locked = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(Effect.uninterruptible, writer.withPermits(1));

  const leases = new Map<string, Journal.Lease>();
  let storage: Storage["Service"] | undefined;
  const active = new Map<string, Claim>();
  const occupancy = () => [...leases.values(), ...active.values()];
  const receipts = new Map<string, Schema.Json>();
  // A failed selector or expiry loop cannot make progress by waiting for more inputs.
  const stopped = Deferred.makeUnsafe<never, EngineError>();

  const stop = (cause: Cause.Cause<EngineError>) =>
    Deferred.fail(stopped, EngineError.make({ cause }));

  let next = 0;
  let changed = Deferred.makeUnsafe<void>();

  // A fresh Deferred per revision. Latch.release would lose a wake that lands
  // between reading the queue and starting to wait.
  const wake = () => {
    const previous = changed;
    changed = Deferred.makeUnsafe();
    Deferred.doneUnsafe(previous, Effect.void);
  };

  const finish = Effect.fnUntraced(function* (
    token: string,
    claim: Claim,
    completedAt: number,
    results?: Rpc.Success<Procedure>,
    exit?: Schema.Json,
    failure?: Cause.Cause<EngineError>,
  ) {
    const { owner, items, physicalCallId, startedAt } = claim;

    const reports = items.map((item, i) => ({
      physicalCallId,
      attempt: item.attempt,
      startedAt,
      completedAt,
      reply: results?.[i],
    }));

    const { target } = owner;

    if (target) {
      const write = leases.has(token)
        ? Journal.update(
            leases.values().filter((l) => l.token !== token),
            exit === undefined ? undefined : { token, exit },
          )
        : Effect.void;

      yield* target.progress(
        reports.map((report, i) =>
          Dispatch.replied(items[i]!.logicalCallId, report, target.policy.maxAttempts),
        ),
        write,
        failure,
      );
    } else {
      for (const [i, item] of items.entries()) {
        owner.results[item.index] = reports[i]!;
      }
    }

    active.delete(token);
    leases.delete(token);

    if (exit !== undefined) {
      receipts.set(token, exit);
    }

    owner.remaining -= items.length;
    wake();
  });

  // The first rejection wins. Its jobs leave the queue with it.
  const reject = (owner: Claim["owner"], cause: Rejection) => {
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

  const expire = Effect.fnUntraced(function* () {
    const now = yield* Clock.currentTimeMillis;
    let deadline = Infinity;

    for (const [token, claim] of active) {
      if (claim.expires <= now) {
        yield* finish(token, claim, claim.expires);
      } else {
        deadline = Math.min(deadline, claim.expires);
      }
    }

    for (const [token, lease] of leases) {
      if (lease.expires <= now) {
        yield* storage!
          .commit(Journal.update(leases.values().filter((l) => l.token !== token)))
          .pipe(EngineError.refail);

        leases.delete(token);
        wake();
      } else {
        deadline = Math.min(deadline, lease.expires);
      }
    }

    return deadline;
  });

  const wait = Effect.fnUntraced(function* (revision: Deferred.Deferred<void>, deadline: number) {
    const delay = deadline - (yield* Clock.currentTimeMillis);

    if (delay > 0) {
      const signal = Deferred.await(revision);
      yield* Number.isFinite(delay) ? Effect.timeoutOption(signal, delay) : signal;
    }
  });

  // The writer protects both the durable start and installation of its scheduling facts.
  const authorize = Effect.fnUntraced(function* (
    owner: Wave,
    items: Arr.NonEmptyReadonlyArray<Item>,
    selected: Scheduler.PhysicalCall,
    physicalCallId: string,
    at: number,
    direct: boolean,
  ) {
    const token = SecureRandom.uuidV4Unsafe();
    const grant = next++;
    const pipeline = owner.target?.pipeline ?? "";
    const expires = direct ? Infinity : at + Math.min(lifetime, owner.timeoutMs);

    const lease =
      !direct && owner.target
        ? {
            token,
            grant,
            pipeline,
            physicalCallId,
            expires,
            limit: Number.isFinite(owner.timeoutMs) ? at + owner.timeoutMs : null,
          }
        : undefined;

    const charges = Array.from(owner.demands, ([budget, { rows }]) => ({
      budget,
      rows: items.map(({ index }) => ({
        grant,
        at,
        pipeline,
        physicalCallId,
        demand: rows[index],
      })),
    }));

    if (owner.target) {
      const write = Effect.gen(function* () {
        if (lease) {
          yield* Journal.update([...leases.values(), lease]);
        }

        for (const charge of charges) {
          for (const row of charge.rows) {
            yield* charge.budget.table.insert(row);
          }
        }
      });

      const starts = items.map(({ logicalCallId, attempt }) =>
        Event.Started({
          logicalCallId,
          report: { physicalCallId, attempt, startedAt: at },
        }),
      );

      const result = yield* Effect.result(owner.target.progress(starts, write));

      if (Result.isFailure(result)) {
        reject(owner, Cause.fail(result.failure));
        wake();
        return;
      }
    }

    for (const id of selected.calls) {
      pending.delete(id);
    }

    if (lease) {
      leases.set(token, lease);
    }

    const claim = { grant, items, owner, physicalCallId, startedAt: at, expires };
    active.set(token, claim);

    for (const charge of charges) {
      charge.budget.history.push(...charge.rows);
    }

    wake();
    return { token, claim };
  });

  const acquire = Effect.fnUntraced(function* (direct: boolean) {
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      let deadline = Infinity;
      const revision = changed;

      if (pending.size) {
        const jobs = new Map(pending);
        const entries = new Map(Array.from(jobs, ([id, job]) => [id, job.entry]));
        const check = snapshot(budgets.values(), occupancy(), jobs.values());

        const batch = (call: Scheduler.PhysicalCall) => {
          Scheduler.validate(entries, call);
          return {
            owner: jobs.get(call.calls[0])!.owner,
            items: Arr.map(call.calls, (id) => jobs.get(id)!.item),
          };
        };

        const selected = yield* scheduler.select({
          now,
          pending: Array.from(entries.values()),
          evaluate: (call) => {
            const evaluation = check(batch(call), now);
            deadline = Math.min(deadline, recheckAt(evaluation));
            return evaluation;
          },
        });

        if (revision !== changed) {
          continue;
        }

        if (selected) {
          const candidate = batch(selected);
          const { owner, items } = candidate;
          const physicalCallId = SecureRandom.uuidV4Unsafe();

          const encoded = yield* Effect.result(
            Effect.gen(function* () {
              const request = yield* Dispatch.payload(physicalCallId, items);

              const input = direct
                ? yield* Schema.decodeEffect(owner.rpc.payloadSchema)(request)
                : request;

              const payload = direct
                ? null
                : yield* Schema.encodeEffect(Schema.toCodecJson(owner.rpc.payloadSchema))(input);

              return { input, payload };
            }),
          );

          if (Result.isFailure(encoded)) {
            reject(owner, Cause.fail(encoded.failure));
            wake();
            continue;
          }

          // The revision fences every queue mutation across async selection and
          // encoding. Time can change independently. Check it again at commit.
          const granted = yield* locked(
            Effect.gen(function* () {
              const at = yield* Clock.currentTimeMillis;

              if (
                revision !== changed &&
                (owner.demands.size || selected.calls.some((id) => !pending.has(id)))
              ) {
                return;
              }

              const evaluation = check(candidate, at);

              if (evaluation.status === "ready") {
                return yield* authorize(owner, items, selected, physicalCallId, at, direct);
              }

              // A time window may have closed during selection. Let another
              // eligible batch run instead of sleeping on this one's deadline.
              if (at !== now && check(candidate, now).status === "ready") {
                return;
              }

              deadline = Math.min(deadline, recheckAt(evaluation));
              return null;
            }),
          );

          if (granted) {
            return { ...granted, ...encoded.success };
          }

          if (granted === undefined) {
            continue;
          }
        }
      }

      // Outside-TI: timers only supply new observations. A deadline never grants a slot.
      yield* wait(revision, deadline);
    }
  });

  const take = (direct: boolean) =>
    acquire(direct).pipe(
      Effect.onErrorIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) => stop(cause),
      ),
    );

  const layer = Control.toLayer({
    Acquire: () =>
      Effect.map(take(false), ({ token, claim: { owner }, payload }) => ({
        token,
        renewAfterMs,
        tag: owner.rpc._tag,
        payload,
        ...(owner.parent && { parent: owner.parent }),
      })),
    Renew: Effect.fnUntraced(function* ({ token }) {
      const now = yield* Clock.currentTimeMillis;
      const claim = active.get(token);

      const lease = leases.get(token);

      if (lease && lease.expires > now && (!claim || isOpen(claim.owner.phase))) {
        const renewed = { ...lease, expires: Math.min(now + lifetime, lease.limit ?? Infinity) };

        yield* storage!
          .commit(Journal.update(leases.values().map((l) => (l.token === token ? renewed : l))))
          .pipe(Effect.orDie);

        leases.set(token, renewed);

        if (claim) {
          claim.expires = renewed.expires;
        }

        return;
      }

      if (!claim || !isOpen(claim.owner.phase) || claim.expires <= now) {
        return yield* StaleAssignment.make();
      }

      claim.expires = Math.min(now + lifetime, claim.startedAt + claim.owner.timeoutMs);
    }, locked),
    Complete: Effect.fnUntraced(function* ({ token, exit }) {
      while (!active.has(token) && leases.has(token)) {
        yield* Deferred.await(changed);
      }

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

      // Decoding can suspend. Recheck authority and duplicate delivery here.
      return yield* locked(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;

          if (receipts.has(token) && Equal.equals(receipts.get(token), exit)) {
            return;
          }

          if (active.get(token) !== claim || claim.expires <= now) {
            return yield* StaleAssignment.make();
          }

          if (Exit.isFailure(reply) && !owner.target) {
            reject(owner, reply.cause);
          }

          yield* finish(
            token,
            claim,
            now,
            Exit.isSuccess(reply) ? reply.value : undefined,
            exit,
            Exit.isFailure(reply)
              ? Cause.map(reply.cause, (cause) => EngineError.make({ cause }))
              : undefined,
          ).pipe(Effect.orDie);
        }),
      );
    }),
  });

  const submit = Effect.fn("Assignments.submit", { captureStackTrace: false })(function* (
    rpc: Procedure,
    calls: readonly Dispatch.Call[],
    target?: Target,
  ) {
    const { batch, timeout } = Context.get(rpc.annotations, Requirements);
    const maxSize = batch?.maxSize ?? 1;

    if (!Number.isSafeInteger(maxSize) || maxSize < 1) {
      return yield* Effect.die("Invalid batch size");
    }

    const span = yield* Effect.option(Effect.currentSpan);

    const parent = Option.getOrUndefined(
      Option.map(span, ({ traceId, spanId, sampled }) => ({ traceId, spanId, sampled })),
    );

    const owner: Wave = {
      rpc,
      demands: new Map(),
      timeoutMs: Duration.toMillis(timeout ?? Duration.infinity),
      parent,
      phase: Phase.Open(),
      remaining: calls.length,
      ...(target && { target }),
      results: [],
    };

    const checks = requirements.get(rpc._tag)!;

    if (checks.size) {
      const inputs = calls.map((call) => call.input);

      for (const [budget, prepare] of checks) {
        const demand = yield* prepare(inputs);
        owner.demands.set(budget, demand);
      }
    }

    const jobs: Job[] = [];
    const now = yield* Clock.currentTimeMillis;
    const wave = next;
    const check = snapshot(budgets.values(), occupancy(), pending.values());

    for (const [index, call] of calls.entries()) {
      const { input } = call;

      const entry = {
        id: next++,
        wave,
        maxSize,
        batchKey: batch?.key && project(input, batch.key),
      };

      const item = { ...call, index };

      const evaluation = yield* Effect.try({
        try: () => check({ owner, items: [item] }, now),
        catch: (cause) => EngineError.make({ cause }),
      });

      if (evaluation.status === "impossible") {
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
        const deadline = target ? Infinity : yield* locked(expire());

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
      const calls = inputs.map((input) => ({
        input,
        logicalCallId: SecureRandom.uuidV4Unsafe(),
        attempt: 1,
        wait: false,
      }));

      const reports = yield* Dispatch.retry(group.requests.get(tag)!, calls, (rpc, items) =>
        submit(rpc, items),
      );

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

  const lookup = (tag: string): Effect.Effect<Procedure> => {
    const rpc = group.requests.get(tag);
    return rpc
      ? Effect.succeed(rpc)
      : Effect.die(`Missing implementation for function or outbox: ${tag}`);
  };

  const open = Effect.fnUntraced(function* (db: Storage["Service"]) {
    storage = db;
    const saved = yield* Journal.load(db);

    for (const lease of saved.leases) {
      leases.set(lease.token, lease);
      next = Math.max(next, lease.grant + 1);
    }

    for (const receipt of saved.receipts) {
      receipts.set(receipt.token, receipt.exit);
    }

    for (const budget of budgets.values()) {
      const { rows } = yield* db.snapshot(budget.table);
      budget.history = [...rows];

      for (const row of rows) {
        next = Math.max(next, row.grant + 1);
      }
    }

    yield* locked(expire());

    yield* Effect.gen(function* () {
      while (true) {
        const revision = changed;
        const deadline = yield* locked(expire());
        yield* wait(revision, deadline);
      }
    }).pipe(
      Effect.onErrorIf((cause) => !Cause.hasInterruptsOnly(cause), stop),
      Effect.forkScoped,
    );
  }, EngineError.refail);

  const restore = (call: PhysicalCall, target: Target, rpc: Procedure) => {
    const lease = leases
      .values()
      .find((l) => l.pipeline === target.pipeline && l.physicalCallId === call.physicalCallId);

    if (!lease) {
      return false;
    }

    const items = Arr.map(call.calls, ({ logicalCallId, attempt }, index) => ({
      logicalCallId,
      attempt,
      index,
    }));

    const owner: Claim["owner"] = {
      rpc,
      target,
      phase: Phase.Open(),
      remaining: items.length,
      results: [],
      timeoutMs: Infinity,
    };

    active.set(lease.token, { ...lease, owner, items, startedAt: call.authorizedAt });
    wake();
    return true;
  };

  // Direct slots have identical capabilities. Only one needs to select the next batch.
  const selector = yield* Semaphore.make(1);

  const direct = (invoke: ReturnType<typeof Dispatch.make>) =>
    Effect.gen(function* () {
      while (true) {
        const { claim, input, token } = yield* take(true).pipe(selector.withPermits(1));

        const result = yield* Effect.exit(invoke(claim.owner.rpc, input));

        yield* locked(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;

            yield* finish(
              token,
              claim,
              now,
              Exit.isSuccess(result) ? result.value : undefined,
              undefined,
              Exit.isFailure(result) ? result.cause : undefined,
            ).pipe(
              Effect.catchCause((cause) =>
                Effect.sync(() => {
                  active.delete(token);
                  reject(claim.owner, cause);
                  wake();
                }),
              ),
            );
          }),
        );
      }
    });

  const execute = Effect.fnUntraced(function* (
    rpc: Procedure,
    calls: readonly Dispatch.Call[],
    target: Target,
  ) {
    yield* Effect.forEach(
      Map.groupBy(calls, Dispatch.delay(target.policy)),
      ([ms, batch]) => {
        const work = submit(rpc, batch, target);
        return ms > 0 ? work.pipe(Effect.delay(ms)) : work;
      },
      { concurrency: Dispatch.concurrency, discard: true },
    );
  }, EngineError.refail);

  const dispatch = {
    lookup,
    open,
    restore,
    execute,
    locked,
    direct,
    stopped: Deferred.await(stopped),
  };

  return { layer, run, dispatch };
});
export type DispatchQueue = Effect.Success<ReturnType<typeof makeMemory>>["dispatch"];
