/** @stability unstable */
import { Requirements } from "@tractorbeam/sdk/Fn";
import { project } from "@tractorbeam/sdk/internal/procedure";
import {
  Control,
  exitCodec,
  InvalidCompletion,
  Stale,
  type Procedure,
} from "@tractorbeam/sdk/internal/workerProtocol";
import { EngineError } from "@tractorbeam/sdk/PipelineEngine";
import { Plan, type Fields, type Query } from "@tractorbeam/sdk/Query";
import type * as Resource from "@tractorbeam/sdk/Resource";
import * as Scheduler from "@tractorbeam/sdk/Scheduler";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { evaluate } from "./internal/evaluate.ts";
import * as LocalDispatch from "./internal/localDispatch.ts";
import * as SnapshotEngine from "./internal/snapshotEngine.ts";
import * as Snapshots from "./internal/snapshots.ts";

export { Control };

type Input<R> = Rpc.Payload<R> extends { inputs: readonly (infer I)[] } ? I : never;
type Output<R> =
  Rpc.Success<R> extends Result.Result<readonly (infer O)[], infer E> ? Result.Result<O, E> : never;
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
  logicalCallIds: readonly string[];
  attempt: number;
  trace: { traceId: string; spanId: string; sampled: boolean } | undefined;
  withdrawn: boolean;
  remaining: number;
  results: Output<Procedure>[];
  done: Deferred.Deferred<void, Rpc.Error<Procedure> | Schema.SchemaError>;
};
type Item = { index: number; input: unknown; demands: Map<Budget, unknown> };
type Job = {
  entry: Scheduler.Computation;
  owner: Wave;
  items: Arr.NonEmptyReadonlyArray<Item>;
  payload?: Schema.Json;
};
type Claim = { job: Job; expires: number };

// One immutable read of usage for an entire selection, even if select suspends.
function snapshot(budgets: Iterable<Budget>, active: Iterable<Claim>, pending: Iterable<Job>) {
  const grants = new Set(Array.from(active, ({ job }) => job.entry.wave));
  const queued = Array.from(pending).flatMap((job) => job.items);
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

      const decode = query[Plan].pipe(Schema.toType, Schema.Array, Schema.decodeUnknownResult);
      const rows = Result.getOrThrow(decode(result));
      cache.set(query, rows);
      return rows;
    });
  }

  return (items: Job["items"], now: number) => {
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

const stale = Stale.make({});
const invalid = InvalidCompletion.make({});
const renewAfterMs = 10_000;
const lifetime = 3 * renewAfterMs;

// One trusted deployment, one JS runtime. Mutations between yields are atomic.
// TODO: Persist the claim, charges and receipt transactionally before acking.
// Retain receipts and usage only for the required retry and accounting windows.
export function makeMemory<R extends Procedure>(group: RpcGroup.RpcGroup<R>) {
  return Effect.gen(function* () {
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

    const acquire = Effect.fnUntraced(function* () {
      while (true) {
        const now = yield* Clock.currentTimeMillis;
        let deadline = Infinity;

        for (const [token, claim] of active) {
          if (claim.expires <= now) {
            active.delete(token);

            if (!claim.job.owner.withdrawn) {
              pending.set(claim.job.entry.id, claim.job);
            }

            wake();
          } else {
            deadline = Math.min(deadline, claim.expires);
          }
        }

        const revision = changed;

        if (pending.size) {
          const jobs = new Map(pending);
          const entries = new Map(Array.from(jobs, ([id, job]) => [id, job.entry]));
          const check = snapshot(budgets.values(), active.values(), jobs.values());

          const batch = (call: Scheduler.PhysicalCall) => {
            Scheduler.validate(entries, call);
            return Arr.flatMap(call.calls, (id) => jobs.get(id)!.items);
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
            const first = jobs.get(selected.calls[0])!;
            const { owner } = first;
            let payload = first.payload;

            if (payload === undefined) {
              const encoded = yield* Effect.result(
                Schema.encodeEffect(Schema.toCodecJson(owner.rpc.payloadSchema))({
                  physicalCallId: SecureRandom.uuidV4Unsafe(),
                  logicalCallIds: Arr.map(items, (item) => owner.logicalCallIds[item.index]!),
                  attempt: owner.attempt,
                  inputs: Arr.map(items, (item) => item.input),
                }),
              );

              if (Result.isFailure(encoded)) {
                Deferred.doneUnsafe(owner.done, Effect.fail(encoded.failure));

                for (const [id, job] of pending) {
                  if (job.owner === owner) {
                    pending.delete(id);
                  }
                }

                wake();
                continue;
              }

              payload = encoded.success;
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

              // Redelivery is one indivisible unit. Never regroup an issued payload.
              const entry = { id: first.entry.id, wave: next++, maxSize: 1 };
              active.set(token, { job: { entry, items, owner, payload }, expires: at + lifetime });

              for (const [budget, demands] of facts.charges) {
                for (const demand of demands) {
                  budget.history.push({ grant: entry.wave, at, demand });
                }
              }

              wake();
              return { token, renewAfterMs, tag: owner.rpc._tag, payload, ...owner.trace };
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
        const wait = Deferred.await(revision);
        const delay = deadline - (yield* Clock.currentTimeMillis);

        if (delay > 0) {
          yield* Number.isFinite(delay) ? Effect.timeoutOption(wait, delay) : wait;
        }
      }
    });

    const layer = Control.toLayer({
      Acquire: acquire,
      Renew: ({ token }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const claim = active.get(token);

          if (!claim || claim.job.owner.withdrawn || claim.expires <= now) {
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

          const { items, owner } = claim.job;

          const reply = yield* Schema.decodeEffect(exitCodec(owner.rpc))(exit).pipe(
            Effect.mapError(() => invalid),
          );

          if (Exit.isFailure(reply)) {
            if (reply.cause.reasons.length !== 1 || !Cause.isFailReason(reply.cause.reasons[0]!)) {
              return yield* Effect.fail(invalid);
            }
          } else if (Result.isSuccess(reply.value) && reply.value.success.length !== items.length) {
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

          if (Exit.isFailure(reply)) {
            Deferred.doneUnsafe(owner.done, Effect.failCause(reply.cause));
          } else {
            for (const [i, item] of items.entries()) {
              owner.results[item.index] = Result.map(reply.value, (values) => values[i]);
            }

            owner.remaining -= items.length;

            if (!owner.remaining) {
              Deferred.doneUnsafe(owner.done, Effect.void);
            }
          }

          wake();
        }),
    });

    const submit = Effect.fn("Assignments.run")(function* (
      rpc: Procedure,
      inputs: readonly unknown[],
      logicalCallIds: readonly string[],
      attempt: number,
    ) {
      const { batch, resources } = Context.get(rpc.annotations, Requirements);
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
        logicalCallIds,
        attempt,
        trace,
        withdrawn: false,
        remaining: inputs.length,
        results: [],
        done: Deferred.makeUnsafe(),
      };

      const jobs: Job[] = [];
      const now = yield* Clock.currentTimeMillis;
      const wave = next;
      const check = snapshot(budgets.values(), active.values(), pending.values());

      for (const [index, input] of inputs.entries()) {
        const demands = new Map<Budget, unknown>();

        for (const { resource, fields } of resources ?? []) {
          demands.set(
            budgets.get(resource.key)!,
            Object.fromEntries(
              Object.entries(fields).map(([key, field]) => [
                key,
                Reflect.get(input as object, field),
              ]),
            ),
          );
        }

        const entry = {
          id: next++,
          wave,
          maxSize,
          batchKey: batch?.key && project(input, batch.key),
        };

        const items = [{ index, input, demands }] as const;

        if (check(items, now).oversized) {
          return yield* Effect.fail({
            _tag: "Unschedulable" as const,
            tag: rpc._tag as string,
            index,
          });
        }

        jobs.push({ entry, items, owner });
      }

      return yield* Effect.gen(function* () {
        for (const job of jobs) {
          pending.set(job.entry.id, job);
        }

        wake();

        if (jobs.length) {
          yield* Deferred.await(owner.done);
        }

        return owner.results;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            // Withdrawal cannot prove the remote handler stopped. Hold its slot
            // until completion or expiry, but never renew or redeliver that job.
            owner.withdrawn = true;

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
      Effect.suspend(() =>
        submit(
          group.requests.get(tag)!,
          inputs,
          inputs.map(() => SecureRandom.uuidV4Unsafe()),
          1,
        ),
      ).pipe(Effect.map((results) => results as Output<Rpc.ExtractTag<R, Tag>>[]));

    const dispatch = LocalDispatch.from(group, (rpc, inputs, ids, attempt) =>
      submit(rpc, inputs, ids, attempt).pipe(
        Effect.mapError((cause) => EngineError.make({ cause })),
      ),
    );

    const Engine = SnapshotEngine.layerWithDispatch(Effect.succeed(dispatch)).pipe(
      Layer.provide(Snapshots.layerMemory),
    );

    return { layer, run, engine: Engine };
  });
}
