/** @stability unstable */
import { Requirements } from "@tractorbeam/sdk/Fn";
import {
  Control,
  exitCodec,
  InvalidCompletion,
  Stale,
  type Procedure,
} from "@tractorbeam/sdk/internal/workerProtocol";
import { Resource, Scheduler } from "@tractorbeam/sdk/scheduling";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

export { Control };

type Input<R> = Rpc.Payload<R> extends { inputs: readonly (infer I)[] } ? I : never;
type Output<R> =
  Rpc.Success<R> extends Result.Result<readonly (infer O)[], infer E> ? Result.Result<O, E> : never;

// The same resource service can have a different projection for each function.
// Each projection is paired with its policy by Resource.request.
type Request<R> = R extends Procedure
  ? {
      fn: Rpc.Tag<R>;
      resource: string;
      project: (input: Input<R>) => unknown;
      policy: Resource.Policy<never>;
    }
  : never;
type Demands = Arr.NonEmptyReadonlyArray<unknown>;
type Budget = {
  policy: Resource.Policy<unknown>;
  history: Array<{ at: number; demands: Demands }>;
};
type Job = Scheduler.PhysicalCall & {
  rpc: Procedure;
  payload: Schema.Json;
  trace: { traceId: string; spanId: string; sampled: boolean } | undefined;
  withdrawn: boolean;
  demands: Map<Budget, Demands>;
  reply: Deferred.Deferred<Rpc.Success<Procedure>, Rpc.Error<Procedure>>;
};

// A free worker asks for one winner. Each subsequent decision sees the previous
// reservation. Compare all feasible batches, preserving proposal order on ties.
function choose(pending: Set<Job>, active: Iterable<Job>, budgets: Iterable<Budget>, now: number) {
  const scores = new Map(Array.from(pending, (job) => [job.calls[0], 0]));
  const running = Array.from(active);

  for (const budget of budgets) {
    const proposals = Array.from(pending).flatMap(({ calls, demands }) => {
      const values = demands.get(budget);
      return values ? [{ calls, demands: values }] : [];
    });

    if (!proposals.length) {
      continue;
    }

    const rows = budget.policy({
      proposals,
      now,
      consumption: budget.history,
      occupied: running.filter((job) => job.demands.has(budget)).length,
    });

    for (const row of rows) {
      if ("available" in row) {
        const totals = new Map<number, number>();

        for (const { call, amount } of row.charges) {
          const id = call.calls[0];

          if (!Number.isFinite(amount) || amount < 0) {
            throw new RangeError("Invalid resource charge");
          }

          const total = (totals.get(id) ?? 0) + amount;
          totals.set(id, total);

          if (!(total <= row.available)) {
            scores.delete(id);
          }
        }
      } else {
        const id = row.call.calls[0];
        const score = scores.get(id);

        if (score === undefined) {
          continue;
        }

        if ("preference" in row) {
          scores.set(id, score + row.preference);
        } else if (!row.eligible) {
          scores.delete(id);
        }
      }
    }
  }

  let best: Job | undefined;
  let high = -Infinity;

  for (const job of pending) {
    const score = scores.get(job.calls[0]);

    if (score !== undefined && score > high) {
      best = job;
      high = score;
    }
  }

  return best;
}

const stale = Stale.make({});
const invalid = InvalidCompletion.make({});
const renewAfterMs = 10_000;
const lifetime = 3 * renewAfterMs;

// One trusted deployment, one JS runtime. Mutations between yields are atomic.
// TODO: Persist the claim, charges and receipt transactionally before acking.
// Retain receipts and usage only for the required retry and accounting windows.
export function makeMemory<R extends Procedure, Services = never>(
  group: RpcGroup.RpcGroup<R>,
  ...requests: readonly Effect.Effect<NoInfer<Request<R>>, never, Services>[]
) {
  return Effect.gen(function* () {
    const scheduler = yield* Scheduler.Scheduler;
    const bindings = yield* Effect.all(requests, { concurrency: 1 });
    const budgets = new Map<string, Budget>();

    for (const { resource, policy } of bindings) {
      const existing = budgets.get(resource);

      if (existing && existing.policy !== policy) {
        return yield* Effect.die(`Conflicting policies for ${resource}`);
      }

      budgets.set(resource, { policy: policy as Resource.Policy<unknown>, history: [] });
    }

    const pending = new Set<Job>();
    const active = new Map<string, { job: Job; expires: number }>();
    const receipts = new Map<string, Schema.Json>();
    let next = 0;
    let changed = Deferred.makeUnsafe<void>();

    const wake = () => {
      const previous = changed;
      changed = Deferred.makeUnsafe();
      Deferred.doneUnsafe(previous, Effect.void);
    };

    const acquire = Effect.fnUntraced(function* () {
      while (true) {
        const now = yield* Clock.currentTimeMillis;

        for (const [token, claim] of active) {
          if (claim.expires <= now) {
            active.delete(token);

            if (!claim.job.withdrawn) {
              pending.add(claim.job);
            }
          }
        }

        const job = choose(
          pending,
          active.values().map((claim) => claim.job),
          budgets.values(),
          now,
        );

        if (job) {
          const token = SecureRandom.uuidV4Unsafe();
          pending.delete(job);
          active.set(token, { job, expires: now + lifetime });

          for (const [budget, demands] of job.demands) {
            budget.history.push({ at: now, demands });
          }

          return { token, renewAfterMs, tag: job.rpc._tag, payload: job.payload, ...job.trace };
        }

        // A policy can depend on time. Poll only while blocked; an empty queue
        // sleeps until submission or the first possible reclamation.
        const wait = Deferred.await(changed);

        const delay = Math.min(
          pending.size ? 100 : Infinity,
          ...active.values().map((c) => c.expires - now),
        );

        yield* Number.isFinite(delay) ? Effect.timeoutOption(wait, delay) : wait;
      }
    });

    const layer = Control.toLayer({
      Acquire: acquire,
      Renew: ({ token }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const claim = active.get(token);

          if (!claim || claim.job.withdrawn || claim.expires <= now) {
            return yield* Effect.fail(stale);
          }

          claim.expires = now + lifetime;
        }),
      Complete: ({ token, exit }) =>
        Effect.gen(function* () {
          const claim = active.get(token);

          if (!claim) {
            if (receipts.has(token) && Equal.equals(receipts.get(token), exit)) {
              return;
            }

            return yield* Effect.fail(stale);
          }

          const { job } = claim;

          const reply = yield* Schema.decodeEffect(exitCodec(job.rpc))(exit).pipe(
            Effect.mapError(() => invalid),
          );

          if (Exit.isFailure(reply)) {
            if (reply.cause.reasons.length !== 1 || !Cause.isFailReason(reply.cause.reasons[0]!)) {
              return yield* Effect.fail(invalid);
            }
          } else if (
            Result.isSuccess(reply.value) &&
            reply.value.success.length !== job.calls.length
          ) {
            return yield* Effect.fail(invalid);
          }

          const now = yield* Clock.currentTimeMillis;

          // Decoding can suspend. Recheck authority and duplicate delivery here.
          if (receipts.has(token) && Equal.equals(receipts.get(token), exit)) {
            return;
          }

          if (active.get(token) !== claim || claim.expires <= now) {
            return yield* Effect.fail(stale);
          }

          active.delete(token);
          receipts.set(token, exit);
          Deferred.doneUnsafe(job.reply, reply);
          wake();
        }),
    });

    // The caller supplies one closed wave of distinct logical misses. Scheduling
    // can reorder batches but never the result positions visible to the caller.
    const run = Effect.fn("Assignments.run")(function* <Tag extends Rpc.Tag<R>>(
      tag: Tag,
      inputs: readonly Input<Rpc.ExtractTag<R, NoInfer<Tag>>>[],
    ) {
      const rpc: Procedure = group.requests.get(tag)!;
      const { batch } = Context.get(rpc.annotations, Requirements);
      const batches = yield* Scheduler.schedule(scheduler, inputs, batch);
      const parent = yield* Effect.option(Effect.currentSpan);

      const trace = Option.getOrUndefined(
        Option.map(parent, ({ traceId, spanId, sampled }) => ({ traceId, spanId, sampled })),
      );

      const jobs: Job[] = [];
      const encode = Schema.encodeEffect(Schema.toCodecJson(rpc.payloadSchema));
      const base = next;
      next += inputs.length;
      // Bisect only intrinsically oversized proposals. A temporarily empty
      // bucket must not silently turn an efficient batch into individual calls.
      const stack = batches.reverse();

      while (stack.length) {
        const { calls } = stack.pop()!;
        const values = Arr.map(calls, (id) => inputs[id]);
        const demands = new Map<Budget, Demands>();

        for (const binding of bindings) {
          if (binding.fn !== tag) {
            continue;
          }

          const budget = budgets.get(binding.resource)!;

          if (demands.has(budget)) {
            return yield* Effect.die("Duplicate resource request");
          }

          demands.set(budget, Arr.map(values, binding.project as (value: unknown) => unknown));
        }

        const now = yield* Clock.currentTimeMillis;

        const tooLarge = demands.entries().some(([budget, values]) => {
          const rows = budget.policy({
            proposals: [{ calls: Arr.map(calls, (id) => id + base), demands: values }],
            occupied: active
              .values()
              .filter(({ job }) => job.demands.has(budget))
              .toArray().length,
            consumption: budget.history,
            now,
          });

          return rows.some(
            (row) =>
              "available" in row &&
              row.maximum !== undefined &&
              row.charges.reduce((total, charge) => total + charge.amount, 0) > row.maximum,
          );
        });

        if (tooLarge) {
          if (calls.length === 1) {
            return yield* Effect.fail({ _tag: "Unschedulable" as const, tag, index: calls[0] });
          }

          const [left, right] = Arr.splitAtNonEmpty(calls, Math.floor(calls.length / 2));

          if (Arr.isArrayNonEmpty(right)) {
            stack.push({ calls: right });
          }

          stack.push({ calls: left });
          continue;
        }

        const payload = yield* encode({
          physicalCallId: SecureRandom.uuidV4Unsafe(),
          logicalCallIds: Arr.map(calls, () => SecureRandom.uuidV4Unsafe()),
          attempt: 1,
          inputs: values,
        });

        jobs.push({
          rpc,
          payload,
          demands,
          calls: Arr.map(calls, (id) => id + base),
          trace,
          withdrawn: false,
          reply: Deferred.makeUnsafe(),
        });
      }

      return yield* Effect.gen(function* () {
        const results: Result.Result<unknown, unknown>[] = [];

        for (const job of jobs) {
          pending.add(job);
        }

        wake();

        for (const job of jobs) {
          const result = yield* Deferred.await(job.reply);

          for (const [i, id] of job.calls.entries()) {
            results[id - base] = Result.map(result, (values) => values[i]);
          }
        }

        return results as Output<Rpc.ExtractTag<R, Tag>>[];
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            // Withdrawal cannot prove the remote handler stopped. Hold its slot
            // until completion or expiry, but never renew or redeliver that job.
            for (const job of jobs) {
              job.withdrawn = true;
              pending.delete(job);
            }

            wake();
          }),
        ),
      );
    });

    return { layer, run };
  });
}
