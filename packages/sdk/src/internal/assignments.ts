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

import * as Dispatch from "./dispatch.ts";
import { evaluate } from "./evaluate.ts";
import { Requirements } from "./fn.ts";
import { EngineError } from "./pipelineEngine.ts";
import { Resources } from "./procedure.ts";
import type { Fields, Query } from "./query.ts";
import * as Resource from "./resource.ts";
import * as Scheduler from "./scheduler.ts";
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
  history: Array<{ grant: number; at: number; demand: unknown }>;
};
type Wave = {
  rpc: Procedure;
  demands: Map<Budget, Resource.Demand>;
  timeoutMs: number;
  parent: { traceId: string; spanId: string; sampled: boolean } | undefined;
  phase: Phase;
  remaining: number;
  starts: Parameters<Dispatch.OnStart>[];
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
type Item = Dispatch.Call & { index: number };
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
  const queued = Array.from(pending);

  const readers = new Map<
    Budget,
    (demand: Resource.Demand, items: readonly Item[], now: number) => Resource.Decision[]
  >();

  for (const budget of budgets) {
    const admitted = budget.history.slice();

    const sources = new Map<string, readonly unknown[]>([
      [budget.tables.active.id, admitted.filter((row) => grants.has(row.grant))],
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

  return ({ owner, items }: Pick<Claim, "owner" | "items">, now: number) =>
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

// One trusted deployment, one JS runtime. Mutations between yields are atomic.
// TODO: Persist the claim, charges and receipt transactionally before acking.
// Then compare effect/cluster's MessageStorage and Sharding for leases and
// redelivery. Keep resource admission and batching here.
// Retain receipts and usage only for the required retry and accounting windows.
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

    for (const { key, tables, prepare } of declarations) {
      let budget = budgets.get(key);

      if (!budget) {
        budget = { tables, history: [] };
        budgets.set(key, budget);
      } else if (budget.tables !== tables) {
        return yield* Effect.die(`Conflicting resource declarations: ${key}`);
      }

      if (checks.has(budget)) {
        return yield* Effect.die(`Duplicate resource requirement: ${key}`);
      }

      const check = yield* prepare;
      checks.set(budget, check);
    }

    requirements.set(tag, checks);
  }

  const pending = new Map<number, Job>();
  const active = new Map<string, Claim>();
  const receipts = new Map<string, Schema.Json>();
  let next = 0;
  let changed = Deferred.makeUnsafe<void>();

  // A fresh Deferred per revision. Latch.release would lose a wake that lands
  // between reading the queue and starting to wait.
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
        attempt: item.attempt,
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
            Dispatch.payload(physicalCallId, items).pipe(
              Effect.flatMap(Schema.encodeEffect(Schema.toCodecJson(owner.rpc.payloadSchema))),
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

          const evaluation = check(candidate, at);

          if (evaluation.status === "ready") {
            const token = SecureRandom.uuidV4Unsafe();

            for (const id of selected.calls) {
              pending.delete(id);
            }

            const grant = next++;

            owner.starts.push([items, physicalCallId, at]);

            active.set(token, {
              grant,
              items,
              owner,
              physicalCallId,
              startedAt: at,
              expires: at + Math.min(lifetime, owner.timeoutMs),
            });

            for (const [budget, { rows }] of owner.demands) {
              for (const { index } of items) {
                budget.history.push({ grant, at, demand: rows[index] });
              }
            }

            wake();
            return {
              token,
              renewAfterMs,
              tag: owner.rpc._tag,
              payload: encoded.success,
              ...(owner.parent && { parent: owner.parent }),
            };
          }

          // A time window may have closed during selection. Let another
          // eligible batch run instead of sleeping on this one's deadline.
          if (at !== now && check(candidate, now).status === "ready") {
            continue;
          }

          deadline = Math.min(deadline, recheckAt(evaluation));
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
    started?: Dispatch.OnStart,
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
      starts: [],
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
    const check = snapshot(budgets.values(), active.values(), pending.values());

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
        // Publish in the submitting engine's fiber. A grant and a reply can
        // arrive before it wakes, so consume starts before checking completion.
        if (started && owner.starts.length) {
          for (const start of owner.starts.splice(0)) {
            yield* started(...start);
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
      const calls = inputs.map((input) => ({
        input,
        logicalCallId: SecureRandom.uuidV4Unsafe(),
        attempt: 1,
        wait: false,
      }));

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

  const dispatch = Dispatch.from(group, (rpc, calls, started) =>
    submit(rpc, calls, started).pipe(EngineError.refail),
  );

  return { layer, run, dispatch };
});
