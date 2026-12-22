import { expect, it } from "@effect/vitest";
import { Fn, type Pipeline, Resource, Worker } from "@tractorbeam/sdk";
import { sometimes } from "@tractorbeam/testing/Sometimes";
import * as Arbitrary from "effect/Arbitrary";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { Unschedulable } from "../src/internal/localPipelineEngine.ts";
import type { ReadError } from "../src/internal/pipelineEngine.ts";
import { RpcId } from "../src/internal/procedure.ts";
import { Control, exitCodec, Rejected } from "../src/internal/workerProtocol.ts";
import * as Assignments from "./assignments.ts";
import { Inference } from "./scheduling.ts";

const Item = Schema.Struct({ id: Schema.Int, tokens: Schema.Finite, group: Schema.String });
const maxAttempts = 2;

const Job = Fn.make("Job", {
  input: Item,
  output: Schema.Int,
  resources: [Inference],
  retry: { maxAttempts },
  batch: { maxSize: 3, maxWait: "1 second", key: ["group"] },
  run: (items) => Effect.succeed(items.map((item) => Result.succeed(item.id * 10))),
});

const between = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));

const lifetime = 30_000;

const payloadSchema = Job[RpcId].payloadSchema;
type Payload = typeof payloadSchema.Type;

type Grant = {
  token: string;
  at: number;
  expires: number;
  payload: Payload;
  // The first accepted exit. An identical report is acknowledged again.
  settled?: Schema.Json;
};

type Slot =
  | { state: "idle" }
  | { state: "acquiring"; fiber: Fiber.Fiber<Grant> }
  | { state: "holding"; grant: Grant };

class Choices {
  #next = 0;
  readonly values: readonly number[];

  constructor(values: readonly number[]) {
    this.values = values;
  }

  get done() {
    return this.#next >= this.values.length;
  }

  pick(n: number) {
    return n <= 1 ? 0 : (this.values[this.#next++] ?? 0) % n;
  }

  item<A>(items: readonly A[]) {
    return items[this.pick(items.length)]!;
  }
}

// A deterministic simulation: generated choices interleave submissions,
// waiter interruptions, acquisitions, renewals, completions, crashes and clock jumps.
// A model of the lease rules predicts every Renew and Complete reply.
it.effect.prop(
  "workers that crash, stall, retry and report late never overdraw capacity or deadlock",
  {
    script: Arbitrary.array(between(0, 65535), { minLength: 60, maxLength: 200 }),
    workers: between(1, 4),
    limit: between(1, 3),
    capacity: between(4, 8),
    refillMs: between(200, 2000),
  },
  ({ script, workers, limit, capacity, refillMs }) =>
    Effect.gen(function* () {
      const c = new Choices(script);
      const log: string[] = [];
      const fail = (message: string) => expect.fail(`${message}\n\nSimulation:\n${log.join("\n")}`);

      const queue = yield* Assignments.makeMemory(Worker.make(Job)).pipe(
        Effect.provide(
          Inference.layer(
            Resource.maxConcurrency(limit),
            Resource.tokenBucket({ limit: capacity, window: refillMs, tokens: (d) => d.tokens }),
          ),
        ),
      );

      const engine = yield* RpcTest.makeClient(Control).pipe(Effect.provide(queue.layer));

      const now = Clock.currentTimeMillis;

      const waves: {
        inputs: (typeof Item.Type)[];
        done: Pipeline.Evaluation<Fn.Status<number, never>[]>;
        fiber: Fiber.Fiber<Fn.Status<number, never>[], ReadError>;
        interrupted: boolean;
      }[] = [];

      const owner = new Map<number, (typeof waves)[number]>();
      const grants: Grant[] = [];
      const slots: Slot[] = Array.from({ length: workers }, () => ({ state: "idle" }));
      const settled = new Set<string>();
      const latest = new Map<number, Payload["attempts"][number]>();
      let nextId = 0;

      // States the invariants are about. Each must occur in some run.
      const reached = {
        batched: false,
        retried: false,
        refused: false,
        stale: false,
        acknowledged: false,
        unschedulable: false,
      };

      const settle = Effect.gen(function* () {
        for (let i = 0; i < 20; i++) {
          yield* Effect.yieldNow;
        }
      });

      const reply = (values: readonly number[]) =>
        Schema.encodeEffect(exitCodec(Job[RpcId]))(Exit.succeed(values.map(Result.succeed))).pipe(
          Effect.orDie,
        );

      const correct = (grant: Grant) => reply(grant.payload.inputs.map((input) => input.id * 10));

      // One clock jump can resolve several acquisitions, so grants are judged
      // at their own time, not in the order this loop observes them.
      const live = (at: number) =>
        grants.filter((g) => g.at <= at && g.settled === undefined && g.expires > at);

      // Check every new grant against capacity, batching and identity rules.
      const admit = (grant: Grant) => {
        const { payload, at } = grant;
        const { inputs, attempts } = payload;
        const logicalCallIds = attempts.map((item) => item.logicalCallId);
        const holders = live(at);

        if (holders.length >= limit) {
          fail(`Grant ${grant.token} at ${at} exceeds the concurrency limit ${limit}`);
        }

        if (
          inputs.length < 1 ||
          inputs.length > 3 ||
          new Set(inputs.map((i) => i.group)).size !== 1 ||
          logicalCallIds.length !== inputs.length ||
          new Set(logicalCallIds).size !== inputs.length ||
          new Set(inputs.map((i) => owner.get(i.id))).size !== 1
        ) {
          fail(`Grant ${grant.token} is not one compatible batch from one wave`);
        }

        const busy = new Set(
          holders.flatMap((g) => g.payload.attempts.map((a) => a.logicalCallId)),
        );

        if (logicalCallIds.some((id) => busy.has(id) || settled.has(id))) {
          fail(`Grant ${grant.token} reassigns a logical call that is live or settled`);
        }

        if (grants.some((g) => g.payload.physicalCallId === payload.physicalCallId)) {
          fail(`Reused physical call ${payload.physicalCallId}`);
        }

        for (const [i, input] of inputs.entries()) {
          const previous = latest.get(input.id);
          const current = attempts[i]!;

          if (
            current.attempt !== (previous?.attempt ?? 0) + 1 ||
            current.attempt > maxAttempts ||
            (previous && previous.logicalCallId !== current.logicalCallId)
          ) {
            fail(
              `Invalid attempt ${current.attempt} for input ${input.id}, call ${current.logicalCallId}`,
            );
          }

          latest.set(input.id, current);
        }

        grants.push(grant);
        reached.batched ||= inputs.length > 1;
        reached.retried ||= attempts.some((item) => item.attempt > 1);

        if (balance(at) < -1e-9) {
          fail(`Grant ${grant.token} overdraws the token bucket to ${balance(at)}`);
        }
      };

      // The bucket starts full, refills linearly and charges at each grant.
      const balance = (at: number) => {
        let tokens = capacity;
        let last = 0;

        for (const g of grants.filter((g) => g.at <= at).toSorted((a, b) => a.at - b.at)) {
          tokens = Math.min(capacity, tokens + ((g.at - last) * capacity) / refillMs);
          tokens -= g.payload.inputs.reduce((total, i) => total + i.tokens, 0);
          last = g.at;
        }

        return Math.min(capacity, tokens + ((at - last) * capacity) / refillMs);
      };

      // A completion or expiry is a queue change. With a free slot and a full
      // bucket, any unassigned input is admissible, so a waiting worker gets it.
      const conserving = (at: number) => {
        const held = new Set(live(at).flatMap((g) => g.payload.inputs.map((i) => i.id)));

        const waiting = waves
          .filter(({ inputs }) => inputs.every((i) => i.tokens <= capacity))
          .flatMap(({ inputs }) =>
            inputs.filter(({ id }) => {
              const item = latest.get(id);
              return (
                !held.has(id) &&
                (!item || (item.attempt < maxAttempts && !settled.has(item.logicalCallId)))
              );
            }),
          );

        if (
          waiting.length &&
          slots.some((slot) => slot.state === "acquiring") &&
          live(at).length < limit &&
          balance(at) >= capacity - 1e-9
        ) {
          fail(`At ${at} a worker waits while [${waiting.map((i) => i.id)}] could run`);
        }
      };

      const poll = Effect.gen(function* () {
        yield* settle;
        const acquired: Grant[] = [];

        for (const [w, slot] of slots.entries()) {
          if (slot.state === "acquiring") {
            const exit = slot.fiber.pollUnsafe();

            if (exit) {
              if (Exit.isFailure(exit)) {
                fail(`Acquire failed for worker ${w}`);
              } else {
                acquired.push(exit.value);
                log.push(`  worker ${w} acquired [${exit.value.payload.inputs.map((i) => i.id)}]`);
                slots[w] = { state: "holding", grant: exit.value };
              }
            }
          }
        }

        // A jump can authorize both an original attempt and its retry on different slots.
        for (const grant of acquired.sort((a, b) => a.at - b.at)) {
          admit(grant);
        }

        const at = yield* now;
        conserving(at);
      });

      const acquire = (w: number) =>
        Effect.gen(function* () {
          const fiber = yield* engine.Acquire().pipe(
            Effect.flatMap(({ token, payload }) =>
              Effect.gen(function* () {
                const at = yield* now;
                const decoded = yield* Schema.decodeUnknownEffect(payloadSchema)(payload);
                return { token, at, expires: at + lifetime, payload: decoded };
              }),
            ),
            Effect.orDie,
            Effect.forkChild,
          );

          slots[w] = { state: "acquiring", fiber };
        });

      const complete = (grant: Grant, exit: Schema.Json, valid: boolean) =>
        Effect.gen(function* () {
          const at = yield* now;

          const result = yield* Effect.result(engine.Complete({ token: grant.token, exit }));

          const tag = Result.isSuccess(result) ? "ok" : result.failure._tag;

          let expected: string[];

          if (grant.settled !== undefined) {
            expected = [Equal.equals(grant.settled, exit) ? "ok" : "StaleAssignment"];
          } else if (at >= grant.expires) {
            // An expired claim may decode the report before checking authority.
            expected = valid ? ["StaleAssignment"] : ["StaleAssignment", "InvalidCompletion"];
          } else {
            expected = [valid ? "ok" : "InvalidCompletion"];
          }

          log.push(`  complete ${grant.token.slice(0, 4)} at ${at}: ${tag}`);

          if (!expected.includes(tag)) {
            fail(`Complete at ${at} returned ${tag}, expected ${expected.join(" or ")}`);
          }

          reached.stale ||= tag === "StaleAssignment";
          reached.acknowledged ||= tag === "ok" && grant.settled !== undefined;

          if (tag === "ok" && grant.settled === undefined) {
            grant.settled = exit;

            for (const item of grant.payload.attempts) {
              settled.add(item.logicalCallId);
            }
          }
        });

      const step = Effect.gen(function* () {
        const action = c.pick(6);

        if (action === 0) {
          const ms = c.item([0, 1, 250, 1000, 9_999, 10_000, 29_999, 31_000]);
          log.push(`tick ${ms}`);
          yield* TestClock.adjust(ms);
        } else if (action === 1 && waves.length < 4) {
          const inputs = Array.from({ length: 1 + c.pick(4) }, () => ({
            id: nextId++,
            tokens: c.pick(12) === 11 ? capacity + 1 : 1 + c.pick(3),
            group: c.item(["a", "b"]),
          }));

          const { done } = yield* queue.submit(Job, inputs);
          const fiber = yield* done.pipe(Effect.forkChild);
          const wave = { inputs, done, fiber, interrupted: false };
          waves.push(wave);

          for (const input of inputs) {
            owner.set(input.id, wave);
          }

          log.push(`submit ${inputs.map((i) => `${i.id}:${i.group}/${i.tokens}`).join(" ")}`);
        } else if (action === 2 && waves.some((w) => !w.interrupted && !w.fiber.pollUnsafe())) {
          const wave = c.item(waves.filter((w) => !w.interrupted && !w.fiber.pollUnsafe()));
          wave.interrupted = true;
          log.push(`interrupt waiter [${wave.inputs.map((i) => i.id)}]`);
          yield* Fiber.interrupt(wave.fiber);
          // The insert is durable. Observe the same receipt again without resubmitting the inputs.
          wave.fiber = yield* wave.done.pipe(Effect.forkChild);
        } else if (slots.some((slot) => slot.state !== "acquiring")) {
          // Waiting workers cannot act until a grant arrives.
          const ready = [...slots.keys()].filter((i) => slots[i]!.state !== "acquiring");
          const w = c.item(ready);
          const slot = slots[w]!;

          if (slot.state === "idle") {
            log.push(`worker ${w} acquires`);
            yield* acquire(w);
          } else if (slot.state === "holding") {
            const { grant } = slot;
            const kind = c.pick(7);

            log.push(
              `worker ${w} ${["completes", "completes", "renews", "reports a short result", "crashes", "rejects the batch", "completes twice"][kind]}`,
            );

            if (kind <= 1) {
              const exit = yield* correct(grant);
              yield* complete(grant, exit, true);
              slots[w] = { state: "idle" };
            } else if (kind === 2) {
              const at = yield* now;
              const result = yield* Effect.result(engine.Renew({ token: grant.token }));
              const ok = grant.settled === undefined && at < grant.expires;

              if (Result.isSuccess(result) !== ok) {
                fail(`Renew at ${at} returned ${Result.isSuccess(result) ? "ok" : "stale"}`);
              }

              if (ok) {
                grant.expires = at + lifetime;
              }

              reached.refused ||= !ok;
            } else if (kind === 3) {
              const short = yield* reply(grant.payload.inputs.slice(1).map(() => 0));
              yield* complete(grant, short, false);
            } else if (kind === 4) {
              // The process dies holding the grant. A replacement starts idle.
              slots[w] = { state: "idle" };
            } else if (kind === 5) {
              const exit = yield* Rejected.make({ reason: "InvalidBatch" }).pipe(
                Exit.fail,
                Schema.encodeEffect(exitCodec(Job[RpcId])),
                Effect.orDie,
              );

              yield* complete(grant, exit, true);
              slots[w] = { state: "idle" };
            } else {
              const exit = yield* correct(grant);
              yield* complete(grant, exit, true);
              yield* complete(grant, structuredClone(exit), true);
              slots[w] = { state: "idle" };
            }
          }
        }

        yield* poll;
      });

      while (!c.done) {
        yield* step;
      }

      // Drain: every worker behaves until all waves finish. A wave still
      // running after ten virtual minutes means the queue stopped making progress.
      log.push("drain");

      for (let round = 0; round < 600 && waves.some((w) => !w.fiber.pollUnsafe()); round++) {
        for (const [w, slot] of slots.entries()) {
          if (slot.state === "idle") {
            yield* acquire(w);
          } else if (slot.state === "holding") {
            const exit = yield* correct(slot.grant);
            yield* complete(slot.grant, exit, true);
            slots[w] = { state: "idle" };
          }
        }

        yield* poll;
        yield* TestClock.adjust(1000);
        yield* poll;
      }

      for (const wave of waves) {
        const exit = wave.fiber.pollUnsafe();

        if (!exit) {
          fail(`Wave [${wave.inputs.map((i) => i.id)}] never finished`);
        } else if (Exit.isSuccess(exit)) {
          expect(exit.value, log.join("\n")).toEqual(
            wave.inputs.map(({ id }) => {
              const item = latest.get(id);
              return item?.attempt === maxAttempts && !settled.has(item.logicalCallId)
                ? { _tag: "Indeterminate" }
                : { _tag: "Succeeded", value: id * 10 };
            }),
          );
        } else {
          const error = exit.cause.pipe(Cause.findError, Result.getOrThrow);

          if (error._tag !== "EngineError") {
            fail(String(error));
          } else if (wave.inputs.some((input) => input.tokens > capacity)) {
            expect(error.cause, log.join("\n")).toBeInstanceOf(Unschedulable);
            reached.unschedulable = true;
          } else {
            expect(error.cause, log.join("\n")).toBeInstanceOf(Rejected);
          }
        }
      }

      for (const slot of slots) {
        if (slot.state === "acquiring") {
          yield* Fiber.interrupt(slot.fiber);
        }
      }

      sometimes(reached.batched, "a grant batched several inputs");
      sometimes(reached.retried, "an input was granted a second attempt");
      sometimes(reached.refused, "a renewal was refused");
      sometimes(reached.stale, "a late or conflicting completion was rejected as stale");
      sometimes(reached.acknowledged, "a repeated identical completion was acknowledged");
      sometimes(reached.unschedulable, "an input too large for capacity failed its wave");
    }),
  // Refused renewals and retries each occur in about one run in eight, so
  // 100 runs almost never miss either.
  { timeout: 60_000, arbitrary: { runs: 100 } },
);
