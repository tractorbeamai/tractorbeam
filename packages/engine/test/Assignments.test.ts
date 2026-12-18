import { expect, it } from "@effect/vitest";
import * as Assignments from "@tractorbeam/engine/Assignments";
import { Fn, Resource, Scheduler, Worker } from "@tractorbeam/sdk";
import { exitCodec } from "@tractorbeam/sdk/internal/workerProtocol";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpEffect from "effect/http/HttpEffect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  EmbeddingsLive,
  Inference,
  InferenceLive,
  concurrency,
  tokenBucket,
  FairShare,
  FairShareLive,
  DocumentLock,
  DocumentLockLive,
  PromptCache,
  PromptCacheLive,
} from "../../../examples/Scheduling.ts";

const worker = Worker.make(EmbeddingsLive);
const makeQueue = Assignments.makeMemory(worker.rpcs);
const required: Effect.Services<typeof makeQueue> = "Resource/Inference";
required satisfies "Resource/Inference";
const row = (text: string) => ({ text, estimatedTokens: Math.ceil(text.length / 4) });

it.effect("a real worker processes a closed wave through the engine control RPCs", () =>
  Effect.gen(function* () {
    const queue = yield* makeQueue.pipe(Effect.provide(InferenceLive));

    const http = yield* RpcServer.toHttpEffect(Assignments.Control).pipe(
      Effect.provide(Layer.merge(queue.layer, RpcSerialization.layerJson)),
    );

    const serve = HttpEffect.toWebHandler(http);

    const slot = yield* Worker.run(worker).pipe(
      Effect.provide(
        RpcClient.layerProtocolHttp({ url: "https://engine.example/rpc" }).pipe(
          Layer.provide(RpcSerialization.layerJson),
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, (url, init) => serve(new Request(url, init))),
      Effect.forkChild,
    );

    const results = yield* queue.run("EmbedTrace", [row("one"), row("longer")]);
    results satisfies Result.Result<readonly number[], never>[];
    expect(results).toEqual([Result.succeed([3]), Result.succeed([6])]);
    yield* Fiber.interrupt(slot);
  }),
);

const report = (token: string, sizes: number[]) =>
  Effect.gen(function* () {
    const reply = Exit.succeed(Result.succeed(sizes.map((n) => [n])));
    const exit = yield* Schema.encodeEffect(exitCodec(EmbeddingsLive.rpc))(reply);

    return { token, exit };
  });

it.effect(
  "renewal extends authority, expiry fences the holder and redelivery preserves identity",
  () =>
    Effect.gen(function* () {
      const queue = yield* Assignments.makeMemory(worker.rpcs).pipe(Effect.provide(InferenceLive));

      const engine = yield* RpcTest.makeClient(Assignments.Control).pipe(
        Effect.provide(queue.layer),
      );

      const wave = yield* queue.run("EmbedTrace", [row("one")]).pipe(Effect.forkChild);
      const first = yield* engine.Acquire();
      yield* TestClock.adjust(10_000);
      yield* engine.Renew(first);
      const waiting = yield* engine.Acquire().pipe(Effect.forkChild);
      yield* TestClock.adjust(29_999);
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(1);
      const second = yield* Fiber.join(waiting);
      expect(second.token).not.toBe(first.token);
      expect(second.payload).toEqual(first.payload);
      const stale = { _tag: "StaleAssignment" };
      const renewal = yield* Effect.flip(engine.Renew(first));

      const late = yield* report(first.token, [4]).pipe(
        Effect.flatMap(engine.Complete),
        Effect.flip,
      );

      expect(renewal).toEqual(stale);
      expect(late).toEqual(stale);
      const malformed = yield* Effect.flip(engine.Complete({ token: second.token, exit: null }));

      const shifted = yield* report(second.token, [3, 4]).pipe(
        Effect.flatMap(engine.Complete),
        Effect.flip,
      );

      expect(malformed).toEqual({ _tag: "InvalidCompletion" });
      expect(shifted).toEqual(malformed);
      const reply = yield* report(second.token, [3]);
      yield* engine.Complete(reply);
      yield* engine.Complete(structuredClone(reply));

      const conflict = yield* report(second.token, [5]).pipe(
        Effect.flatMap(engine.Complete),
        Effect.flip,
      );

      const results = yield* Fiber.join(wave);
      expect(conflict).toEqual(stale);
      expect(results).toEqual([Result.succeed([3])]);
    }),
);

it.effect("two slots cannot overdraw a shared budget or refund tokens on completion", () =>
  Effect.gen(function* () {
    const other = Fn.make("Other", {
      input: Schema.Struct({ tokens: Schema.Finite }),
      output: Schema.String,
      resources: [Inference],
      run: () => Effect.succeed("x"),
    });

    const both = Worker.make(EmbeddingsLive, other);

    const queue = yield* Assignments.makeMemory(both.rpcs).pipe(
      Effect.provide(
        Inference.layer(
          Resource.all(
            concurrency(1),
            tokenBucket({
              capacity: 4,
              refillMs: 1034,
            }),
          ),
        ),
      ),
    );

    const engine = yield* RpcTest.makeClient(Assignments.Control).pipe(Effect.provide(queue.layer));

    const wave = yield* queue
      .run("EmbedTrace", [row("a"), row("123456789")])
      .pipe(Effect.forkChild);

    const first = yield* engine.Acquire();
    const otherWave = yield* queue.run("Other", [{ tokens: 2 }]).pipe(Effect.forkChild);
    const waiting = yield* engine.Acquire().pipe(Effect.forkChild);
    yield* TestClock.adjust(200);
    yield* report(first.token, [1, 9]).pipe(Effect.flatMap(engine.Complete));
    yield* TestClock.adjust(316);
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    const second = yield* Fiber.join(waiting);
    expect(second.tag).toBe("Other");
    const reply = Exit.succeed(Result.succeed(["x"]));
    const exit = yield* Schema.encodeEffect(exitCodec(other.rpc))(reply);
    yield* engine.Complete({ token: second.token, exit });
    const otherResults = yield* Fiber.join(otherWave);
    const results = yield* Fiber.join(wave);
    expect(otherResults).toEqual([Result.succeed("x")]);
    expect(results).toHaveLength(2);
  }),
);

it.effect(
  "oversized batches split before admission and impossible single inputs fail the wave",
  () =>
    Effect.gen(function* () {
      const queue = yield* Assignments.makeMemory(worker.rpcs).pipe(
        Effect.provide(
          Inference.layer(
            tokenBucket({
              capacity: 2,
              refillMs: 1000,
            }),
          ),
        ),
      );

      const engine = yield* RpcTest.makeClient(Assignments.Control).pipe(
        Effect.provide(queue.layer),
      );

      const impossible = yield* Effect.flip(queue.run("EmbedTrace", [row("a"), row("123456789")]));

      expect(impossible).toEqual({
        _tag: "Unschedulable",
        tag: "EmbedTrace",
        index: 1,
      });

      const wave = yield* queue.run("EmbedTrace", [row("12345"), row("x")]).pipe(Effect.forkChild);
      const first = yield* engine.Acquire();
      expect(first.payload).toMatchObject({ inputs: [row("12345")] });
      yield* report(first.token, [5]).pipe(Effect.flatMap(engine.Complete));
      yield* TestClock.adjust(500);
      const second = yield* engine.Acquire();
      expect(second.payload).toMatchObject({ inputs: [row("x")] });
      yield* report(second.token, [1]).pipe(Effect.flatMap(engine.Complete));
      const results = yield* Fiber.join(wave);
      expect(results).toEqual([Result.succeed([5]), Result.succeed([1])]);
    }),
);

it.effect(
  "hard limits override preference, and withdrawal never releases an active slot early",
  () =>
    Effect.gen(function* () {
      const pool = Resource.make("Pool", Schema.Struct({ tokens: Schema.Finite }));

      const single = Fn.make("Single", {
        input: Schema.Struct({ tokens: Schema.Finite }),
        output: Schema.Finite,
        resources: [pool, Inference],
        run: ({ tokens }) => Effect.succeed(tokens),
      });

      const queue = yield* Assignments.makeMemory(Worker.make(single).rpcs).pipe(
        Effect.provide(
          Layer.merge(
            Inference.layer(concurrency(1)),
            pool.layer(({ demands }) =>
              demands[0].tokens < 5
                ? { status: "ready", preference: demands[0].tokens }
                : { status: "waiting" },
            ),
          ),
        ),
      );

      const engine = yield* RpcTest.makeClient(Assignments.Control).pipe(
        Effect.provide(queue.layer),
      );

      const wave = yield* queue
        .run(
          "Single",
          [1, 9, 3].map((tokens) => ({ tokens })),
        )
        .pipe(Effect.forkChild);

      const first = yield* engine.Acquire();
      expect(first.payload).toMatchObject({ inputs: [{ tokens: 3 }] });
      yield* Fiber.interrupt(wave);
      const replacement = yield* queue.run("Single", [{ tokens: 2 }]).pipe(Effect.forkChild);
      const waiting = yield* engine.Acquire().pipe(Effect.forkChild);
      yield* TestClock.adjust(100);
      expect(waiting.pollUnsafe()).toBeUndefined();
      const renewal = yield* Effect.result(engine.Renew(first));
      expect(renewal).toEqual(Result.fail({ _tag: "StaleAssignment" }));
      const reply = Exit.succeed(Result.succeed([3]));
      const exit = yield* Schema.encodeEffect(exitCodec(single.rpc))(reply);
      yield* engine.Complete({ token: first.token, exit });
      const next = yield* Fiber.join(waiting);
      expect(next.payload).toMatchObject({ inputs: [{ tokens: 2 }] });
      yield* Fiber.interrupt(replacement);
    }),
);

it.effect("a custom selector cannot bypass eligibility and sleeps until the exact deadline", () =>
  Effect.gen(function* () {
    const GPU = Resource.make("GPU");

    const fn = Fn.make("Render", {
      input: Schema.String,
      output: Schema.String,
      resources: [GPU],
      run: Effect.succeed,
    });

    const observations: number[] = [];

    const queue = yield* Assignments.makeMemory(Worker.make(fn).rpcs).pipe(
      Effect.provide(
        GPU.layer(({ now }) =>
          now >= 713 ? { status: "ready" } : { status: "waiting", recheckAt: 713 },
        ),
      ),
      Effect.provideService(Scheduler.Scheduler, {
        select: ({ pending, now }) => {
          observations.push(now);
          return Effect.succeed({ calls: [pending.at(-1)!.id] as const });
        },
      }),
    );

    const engine = yield* RpcTest.makeClient(Assignments.Control).pipe(Effect.provide(queue.layer));
    const wave = yield* queue.run("Render", ["a", "b"]).pipe(Effect.forkChild);
    const waiting = yield* engine.Acquire().pipe(Effect.forkChild);
    yield* TestClock.adjust(712);
    expect(waiting.pollUnsafe()).toBeUndefined();
    expect(observations).toEqual([0]);
    yield* TestClock.adjust(1);
    const grant = yield* Fiber.join(waiting);
    expect(grant.payload).toMatchObject({ inputs: ["b"] });
    expect(observations).toEqual([0, 713]);
    yield* Fiber.interrupt(wave);
  }),
);

it.effect("two selectors observing the same free slot cannot both claim it", () =>
  Effect.gen(function* () {
    const paused = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    let first = true;

    const queue = yield* Assignments.makeMemory(worker.rpcs).pipe(
      Effect.provide(Inference.layer(concurrency(1))),
      Effect.provideService(Scheduler.Scheduler, {
        select: Effect.fnUntraced(function* (state: Scheduler.State) {
          const selected = yield* Scheduler.fifo.select(state);

          if (first) {
            first = false;
            yield* Deferred.succeed(paused, undefined);
            yield* Deferred.await(resume);
          }

          return selected;
        }),
      }),
    );

    const engine = yield* RpcTest.makeClient(Assignments.Control).pipe(Effect.provide(queue.layer));
    const wave = yield* queue.run("EmbedTrace", [row("a"), row("two")]).pipe(Effect.forkChild);
    const slow = yield* engine.Acquire().pipe(Effect.forkChild);
    yield* Deferred.await(paused);
    const fast = yield* engine.Acquire();
    yield* Deferred.succeed(resume, undefined);
    yield* TestClock.adjust(1);
    expect(slow.pollUnsafe()).toBeUndefined();
    yield* report(fast.token, [1, 3]).pipe(Effect.flatMap(engine.Complete));
    const results = yield* Fiber.join(wave);
    expect(results).toEqual([Result.succeed([1]), Result.succeed([3])]);
    yield* Fiber.interrupt(slow);
  }),
);

it.effect("a window closing during selection lets the next eligible batch run", () =>
  Effect.gen(function* () {
    const queue = yield* Assignments.makeMemory(worker.rpcs).pipe(
      Effect.provide(
        Inference.layer(({ demands, now }) => ({
          status: demands[0].tokens === 2 || now < 50 ? "ready" : "waiting",
        })),
      ),
      Effect.provideService(Scheduler.Scheduler, {
        select: (state) => Scheduler.fifo.select(state).pipe(Effect.delay(50)),
      }),
    );

    const engine = yield* RpcTest.makeClient(Assignments.Control).pipe(Effect.provide(queue.layer));
    const early = yield* queue.run("EmbedTrace", [row("a")]).pipe(Effect.forkChild);
    const late = yield* queue.run("EmbedTrace", [row("longer")]).pipe(Effect.forkChild);
    yield* TestClock.adjust(0);
    const slot = yield* engine.Acquire().pipe(Effect.forkChild);
    yield* TestClock.adjust(100);
    const grant = yield* Fiber.join(slot);
    expect(grant.payload).toMatchObject({ inputs: [row("longer")] });
    yield* Fiber.interrupt(early);
    yield* Fiber.interrupt(late);
  }),
);

it.effect("a batch consumes one slot and every logical token", () =>
  Effect.gen(function* () {
    const queue = yield* makeQueue.pipe(
      Effect.provide(
        Inference.layer(Resource.all(concurrency(2), tokenBucket({ capacity: 4, refillMs: 1000 }))),
      ),
    );

    const engine = yield* RpcTest.makeClient(Assignments.Control).pipe(Effect.provide(queue.layer));
    const batch = yield* queue.run("EmbedTrace", [row("12345"), row("a")]).pipe(Effect.forkChild);
    const first = yield* engine.Acquire();
    const next = yield* queue.run("EmbedTrace", [row("b")]).pipe(Effect.forkChild);
    const second = yield* engine.Acquire();
    const third = yield* queue.run("EmbedTrace", [row("c")]).pipe(Effect.forkChild);
    const waiting = yield* engine.Acquire().pipe(Effect.forkChild);
    yield* report(second.token, [1]).pipe(Effect.flatMap(engine.Complete));
    yield* TestClock.adjust(249);
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    const last = yield* Fiber.join(waiting);
    expect(last.payload).toMatchObject({ inputs: [row("c")] });
    yield* report(first.token, [5, 1]).pipe(Effect.flatMap(engine.Complete));
    yield* report(last.token, [1]).pipe(Effect.flatMap(engine.Complete));
    yield* Fiber.join(batch);
    yield* Fiber.join(next);
    yield* Fiber.join(third);
  }),
);

it.effect("tenant turns, exclusive documents and warm prefixes compose on one queue", () =>
  Effect.gen(function* () {
    const task = Fn.make("Task", {
      input: Schema.Struct({
        organizationId: Schema.String,
        documentId: Schema.String,
        prefix: Schema.String,
      }),
      output: Schema.String,
      resources: [FairShare, DocumentLock, PromptCache],
      run: (r) => Effect.succeed(r.documentId),
    });

    const queue = yield* Assignments.makeMemory(Worker.make(task).rpcs).pipe(
      Effect.provide([FairShareLive, DocumentLockLive, PromptCacheLive]),
    );

    const engine = yield* RpcTest.makeClient(Assignments.Control).pipe(Effect.provide(queue.layer));

    const inputs = [
      { organizationId: "a", documentId: "locked", prefix: "warm" },
      { organizationId: "a", documentId: "other", prefix: "warm" },
      { organizationId: "b", documentId: "locked", prefix: "warm" },
      { organizationId: "b", documentId: "cold", prefix: "cold" },
      { organizationId: "b", documentId: "hot", prefix: "warm" },
    ];

    const wave = yield* queue.run("Task", inputs).pipe(Effect.forkChild);
    const first = yield* engine.Acquire();
    expect(first.payload).toMatchObject({ inputs: [inputs[0]] });
    const second = yield* engine.Acquire();
    expect(second.payload).toMatchObject({ inputs: [inputs[4]] });
    const third = yield* engine.Acquire();
    expect(third.payload).toMatchObject({ inputs: [inputs[1]] });

    const exit = yield* Result.succeed(["locked"]).pipe(
      Exit.succeed,
      Schema.encodeEffect(exitCodec(task.rpc)),
    );

    yield* engine.Complete({ token: first.token, exit });
    const fourth = yield* engine.Acquire();
    expect(fourth.payload).toMatchObject({ inputs: [inputs[2]] });
    yield* Fiber.interrupt(wave);
  }),
);
