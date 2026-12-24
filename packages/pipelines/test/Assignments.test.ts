import { expect, it } from "@effect/vitest";
import {
  Fn,
  Inbox,
  Pipeline,
  Query,
  Resource,
  View,
  Worker,
  WorkerHttp,
} from "@tractorbeam/pipelines";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpEffect from "effect/http/HttpEffect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { Database } from "../src/internal/database/database.ts";
import { layerAssignments, Unschedulable } from "../src/internal/local/engine.ts";
import { Client } from "../src/internal/worker/outbound.ts";
import {
  Control,
  exitCodec,
  InvalidCompletion,
  StaleAssignment,
} from "../src/internal/worker/protocol.ts";
import { RpcId } from "../src/internal/worker/worker.ts";
import * as Assignments from "./assignments.ts";
import {
  EmbeddingsLive,
  Inference,
  InferenceLive,
  FairShare,
  FairShareLive,
  DocumentLock,
  DocumentLockLive,
  PromptCache,
  PromptCacheLive,
} from "./scheduling.ts";
import { Storage } from "./sqlite.ts";

const worker = Worker.make(EmbeddingsLive);
const embed = EmbeddingsLive.definition;
const makeQueue = Assignments.makeQueue(worker);
const required: Exclude<Effect.Services<typeof makeQueue>, Scope.Scope> = "Resource/Inference";
required satisfies "Resource/Inference";
const row = (text: string) => ({ text, estimatedTokens: Math.ceil(text.length / 4) });

it.effect.prop(
  "an acquired assignment exposes one running attempt until the worker replies",
  {
    value: Schema.Int,
  },
  ({ value }) =>
    Effect.gen(function* () {
      const jobs = Inbox.make("Jobs", { schema: Schema.Struct({ id: Schema.Int }) });
      const echo = Fn.make("Echo", { input: Schema.Int, output: Schema.Int, run: Effect.succeed });

      const results = View.make("Results", {
        query: Query.from(jobs).select((r) => ({ id: echo.call(r.id) })),
      });

      const pipeline = Pipeline.make("Queued", {
        inboxes: [jobs],
        functions: [echo],
        views: [results],
        outboxes: [],
      });

      yield* Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(Control);
        const service = yield* pipeline;

        const evaluation = yield* service.evaluate(jobs.insert([{ id: value }]), {
          wait: false,
        });

        const grant = yield* client.Acquire();

        const payload = yield* Schema.decodeEffect(
          Schema.toCodecJson(echo.Live[RpcId].payloadSchema),
        )(grant.payload);

        const physicalCalls = Query.from(echo.physicalCalls).select((r) => ({
          id: r.physicalCallId,
          status: r.status,
          calls: r.calls,
        }));

        const running = yield* service
          .evaluate(physicalCalls)
          .pipe(Effect.repeat({ until: (rows) => rows.length > 0 }));

        expect(running).toEqual([
          {
            id: payload.physicalCallId,
            status: "running",
            calls: [{ ...payload.attempts[0], result: Option.none() }],
          },
        ]);

        const exit = yield* Schema.encodeEffect(exitCodec(echo.Live[RpcId]))(
          Exit.succeed([Result.succeed(value)]),
        );

        yield* client.Complete({ token: grant.token, exit });
        yield* evaluation;
        const completed = yield* service.evaluate(physicalCalls);

        expect(completed).toEqual([
          {
            id: payload.physicalCallId,
            status: "completed",
            // The database writes -0 as 0.
            calls: [{ ...payload.attempts[0], result: Option.some(Result.succeed(value + 0)) }],
          },
        ]);
      }).pipe(
        Effect.provide(
          pipeline.layer.pipe(
            Layer.provideMerge(layerAssignments(Worker.make(echo))),
            Layer.provide(Storage),
          ),
        ),
      );
    }),
);

it.effect("one outbound slot releases a suspended parent and runs its child", () =>
  Effect.gen(function* () {
    const source = Inbox.make("Jobs", { schema: Schema.Struct({ id: Schema.Int }) });

    const child = Fn.make("Child", {
      input: Schema.Int,
      output: Schema.Int,
      run: (n) => Effect.succeed(n + 1),
    });

    const parent = Fn.make("Parent", {
      input: Schema.Int,
      output: Schema.Int,
      run: Effect.fn("Parent")(function* (n: number) {
        const first = yield* child(n);
        return yield* child(first);
      }),
    });

    const pipeline = Pipeline.make("Nested", {
      inboxes: [source],
      functions: [parent, child],
      outboxes: [],
    });

    const hosted = Worker.make(parent, child);
    const host = yield* Layer.build(layerAssignments(hosted).pipe(Layer.provide(Storage)));
    const client = yield* RpcTest.makeClient(Control).pipe(Effect.provideContext(host));
    yield* Worker.run(hosted).pipe(Effect.provideService(Client, client), Effect.forkChild);

    yield* Effect.gen(function* () {
      const service = yield* pipeline;
      yield* service.evaluate(source.insert([{ id: 3 }]));

      const rows = yield* service.evaluate(
        Query.from(source).select((r) => ({ id: parent.call(r.id) })),
      );

      const attempts = yield* service.evaluate(
        Query.from(parent.physicalCalls)
          .unnest((p) => ({ call: p.calls }))
          .select((p) => ({ attempt: p.call.attempt })),
      );

      expect(rows).toEqual([{ id: 5 }]);
      expect(attempts).toEqual(Array(3).fill({ attempt: 1 }));
    }).pipe(Effect.provide(pipeline.layer), Effect.provideContext(host));
  }),
);

it.effect("a real worker processes a closed wave through the engine control RPCs", () =>
  Effect.gen(function* () {
    const queue = yield* makeQueue.pipe(Effect.provide(InferenceLive));

    const http = yield* RpcServer.toHttpEffect(Control).pipe(
      Effect.provide(Layer.merge(queue.layer, RpcSerialization.layerJson)),
    );

    const serve = HttpEffect.toWebHandler(http);

    const slot = yield* Worker.run(worker).pipe(
      Effect.provide(WorkerHttp.layer({ url: "https://engine.example/rpc" })),
      Effect.provideService(FetchHttpClient.Fetch, (url, init) => serve(new Request(url, init))),
      Effect.forkChild,
    );

    const wave = yield* queue.submit(embed, [row("one"), row("longer")]);
    const results = yield* wave.done;
    results satisfies Fn.Status<readonly number[], never>[];

    expect(results).toEqual([
      { _tag: "Succeeded", value: [3] },
      { _tag: "Succeeded", value: [6] },
    ]);

    yield* Fiber.interrupt(slot);
  }),
);

const report = (token: string, sizes: number[]) =>
  Effect.gen(function* () {
    const reply = Exit.succeed(sizes.map((n) => Result.succeed([n])));
    const exit = yield* Schema.encodeEffect(exitCodec(EmbeddingsLive[RpcId]))(reply);

    return { token, exit };
  });

it.effect("a singleton batch rejects suspension without losing the assignment", () =>
  Effect.gen(function* () {
    const queue = yield* makeQueue.pipe(Effect.provide(InferenceLive));
    const client = yield* RpcTest.makeClient(Control).pipe(Effect.provide(queue.layer));
    const wave = yield* queue.submit(embed, [row("one")]);
    const { token } = yield* client.Acquire();

    const exit = yield* Schema.encodeEffect(exitCodec(EmbeddingsLive.definition[RpcId]))(
      Exit.succeed([{ _tag: "Suspended", calls: [{ functionId: "Child", input: "one" }] }]),
    );

    const error = yield* Effect.flip(client.Complete({ token, exit }));
    expect(error).toBeInstanceOf(InvalidCompletion);
    const reply = yield* report(token, [3]);
    yield* client.Complete(reply);
    const results = yield* wave.done;
    expect(results).toEqual([{ _tag: "Succeeded", value: [3] }]);
  }),
);

it.effect(
  "renewal extends authority and expiry retries only the logical call with fresh authority",
  () =>
    Effect.gen(function* () {
      const retrying = EmbeddingsLive.definition.toLayer({
        retry: { maxAttempts: 2 },
        resources: [Inference.require({ tokens: "estimatedTokens" })],
        run: ({ text }) => Effect.succeed([text.length]),
      });

      const queue = yield* Assignments.makeQueue(Worker.make(retrying)).pipe(
        Effect.provide(
          Inference.layer(
            Resource.tokenBucket({ limit: 1, window: 80_000, tokens: (d) => d.tokens }),
          ),
        ),
      );

      const engine = yield* RpcTest.makeClient(Control).pipe(Effect.provide(queue.layer));

      const wave = yield* queue.submit(embed, [row("one")]);
      const first = yield* engine.Acquire();
      yield* TestClock.adjust(10_000);
      yield* engine.Renew(first);
      const waiting = yield* engine.Acquire().pipe(Effect.forkChild);
      yield* TestClock.adjust(29_999);
      expect(waiting.pollUnsafe()).toBeUndefined();

      const malformedFirst = yield* Effect.flip(
        engine.Complete({ token: first.token, exit: null }),
      );

      expect(malformedFirst).toEqual(InvalidCompletion.make());
      yield* TestClock.adjust(1);
      const stale = StaleAssignment.make();
      const renewal = yield* Effect.flip(engine.Renew(first));

      const late = yield* report(first.token, [4]).pipe(
        Effect.flatMap(engine.Complete),
        Effect.flip,
      );

      expect(renewal).toEqual(stale);
      expect(late).toEqual(stale);

      // Expiry releases the slot but does not refund the token.
      yield* TestClock.adjust(39_999);
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(1);
      const second = yield* Fiber.join(waiting);
      expect(second.token).not.toBe(first.token);
      const decode = Schema.decodeUnknownEffect(retrying[RpcId].payloadSchema);
      const original = yield* decode(first.payload);
      const replacement = yield* decode(second.payload);
      expect(original.attempts[0].attempt).toBe(1);
      expect(replacement.physicalCallId).not.toBe(original.physicalCallId);

      expect(second.payload).toMatchObject({
        inputs: original.inputs,
        attempts: [{ logicalCallId: original.attempts[0].logicalCallId, attempt: 2 }],
      });

      const malformed = yield* Effect.flip(engine.Complete({ token: second.token, exit: null }));

      const shifted = yield* report(second.token, [3, 4]).pipe(
        Effect.flatMap(engine.Complete),
        Effect.flip,
      );

      expect(malformed).toEqual(InvalidCompletion.make());
      expect(shifted).toEqual(malformed);
      const reply = yield* report(second.token, [3]);
      yield* engine.Complete(reply);
      yield* engine.Complete(structuredClone(reply));

      const conflict = yield* report(second.token, [5]).pipe(
        Effect.flatMap(engine.Complete),
        Effect.flip,
      );

      const results = yield* wave.done;
      expect(conflict).toEqual(stale);
      expect(results).toEqual([{ _tag: "Succeeded", value: [3] }]);
    }),
);

it.effect("a timeout starts at admission and ends a renewed claim without another worker", () =>
  Effect.gen(function* () {
    const timed = EmbeddingsLive.definition.toLayer({
      timeout: "2 seconds",
      run: ({ text }) => Effect.succeed([text.length]),
    });

    const queue = yield* Assignments.makeQueue(Worker.make(timed));
    const engine = yield* RpcTest.makeClient(Control).pipe(Effect.provide(queue.layer));
    const { done } = yield* queue.submit(embed, [row("one")]);
    const wave = yield* done.pipe(Effect.forkChild);
    yield* TestClock.adjust(3000);
    const grant = yield* engine.Acquire();
    yield* TestClock.adjust(1999);
    yield* engine.Renew(grant);
    expect(wave.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    const results = yield* Fiber.join(wave);
    expect(results).toEqual([{ _tag: "Indeterminate" }]);
    const late = yield* report(grant.token, [3]).pipe(Effect.flatMap(engine.Complete), Effect.flip);
    expect(late).toEqual(StaleAssignment.make());
  }),
);

it.effect("only failed items retry after backoff and exhaustion retains their typed result", () =>
  Effect.gen(function* () {
    const fn = Fn.make("Lookup", {
      input: Schema.String,
      output: Schema.String,
      error: Schema.String,
      retry: { maxAttempts: 2, initialDelay: 500 },
      batch: { maxSize: 3, maxWait: 0 },
      run: (items) => Effect.succeed(items.map(Result.succeed)),
    });

    const jobs = Inbox.make("Jobs", { schema: Schema.Struct({ key: Schema.String }) });

    const pipeline = Pipeline.make("Retry", {
      inboxes: [jobs],
      functions: [fn],
      outboxes: [],
      views: [
        View.make("Values", {
          query: Query.from(jobs).select((row) => ({ value: fn.call(row.key) })),
        }),
      ],
    });

    const host = yield* Layer.build(
      pipeline.layer.pipe(
        Layer.provideMerge(layerAssignments(Worker.make(fn))),
        Layer.provide(Storage),
      ),
    );

    const service = yield* pipeline.pipe(Effect.provideContext(host));
    const engine = yield* RpcTest.makeClient(Control).pipe(Effect.provideContext(host));

    const done = yield* service.evaluate(jobs.insert(["a", "b", "c"].map((key) => ({ key }))), {
      wait: false,
    });

    const first = yield* engine.Acquire();
    const encode = Schema.encodeEffect(exitCodec(fn[RpcId]));
    const initial = [Result.succeed("ok"), Result.fail("busy"), Result.succeed("done")];
    yield* engine.Complete({ token: first.token, exit: yield* encode(Exit.succeed(initial)) });
    const waiting = yield* engine.Acquire().pipe(Effect.forkChild);
    yield* TestClock.adjust(499);
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    const second = yield* Fiber.join(waiting);

    const original = yield* Schema.decodeUnknownEffect(fn[RpcId].payloadSchema)(first.payload);

    expect(second.payload).toMatchObject({
      inputs: ["b"],
      attempts: [{ logicalCallId: original.attempts[1]!.logicalCallId, attempt: 2 }],
    });

    const exit = yield* encode(Exit.succeed([Result.fail("still busy")]));
    yield* engine.Complete({ token: second.token, exit });

    yield* done;

    const results = yield* service.evaluate(
      Query.from(fn.logicalCalls).select((row) => ({ input: row.input, status: row.status })),
    );

    expect(results).toEqual([
      { input: "a", status: { _tag: "Succeeded", value: "ok" } },
      { input: "b", status: { _tag: "Failed", error: "still busy" } },
      { input: "c", status: { _tag: "Succeeded", value: "done" } },
    ]);
  }),
);

it.effect("calls from separate inserts share a batch that continues the first insert's trace", () =>
  Effect.gen(function* () {
    const fn = Fn.make("Lookup", {
      input: Schema.String,
      output: Schema.String,
      batch: { maxSize: 3, maxWait: 0 },
      run: (items) => Effect.succeed(items.map(Result.succeed)),
    });

    const jobs = Inbox.make("Jobs", { schema: Schema.Struct({ key: Schema.String }) });

    const pipeline = Pipeline.make("Shared", {
      inboxes: [jobs],
      functions: [fn],
      outboxes: [],
      views: [
        View.make("Values", {
          query: Query.from(jobs).select((row) => ({ value: fn.call(row.key) })),
        }),
      ],
    });

    const host = yield* Layer.build(
      pipeline.layer.pipe(
        Layer.provideMerge(layerAssignments(Worker.make(fn))),
        Layer.provide(Storage),
      ),
    );

    const service = yield* pipeline.pipe(Effect.provideContext(host));
    const engine = yield* RpcTest.makeClient(Control).pipe(Effect.provideContext(host));

    const insert = (key: string) =>
      Effect.gen(function* () {
        const { traceId } = yield* Effect.currentSpan;

        const evaluation = yield* service.evaluate(jobs.insert([{ key }]), {
          wait: false,
        });

        return { traceId, evaluation };
      }).pipe(Effect.withSpan(key));

    const { traceId } = yield* insert("a");
    yield* insert("b");
    const grant = yield* engine.Acquire();
    expect(grant.payload).toMatchObject({ inputs: ["a", "b"] });
    expect(grant.parent?.traceId).toBe(traceId);
  }),
);

it.effect("the queue validates the whole wave before evaluating any demand", () =>
  Effect.gen(function* () {
    const queue = yield* makeQueue.pipe(
      Effect.provide(
        Inference.layer(Resource.tokenBucket({ limit: 1, window: 1000, tokens: (d) => d.tokens })),
      ),
    );

    const failure = yield* Effect.flip(
      queue.submit(embed, [row("valid"), { text: "bad", estimatedTokens: NaN }]),
    );

    expect(failure).toMatchObject({ _tag: "EngineError", cause: { _tag: "SchemaError" } });
  }),
);

it.effect("one decoded estimate can supply two demand fields", () =>
  Effect.gen(function* () {
    const quota = Resource.make("Quota", {
      demand: Schema.Struct({ tokens: Schema.FiniteFromString, bytes: Schema.Finite }),
    });

    const fn = Fn.make("Count", {
      input: Schema.Struct({ estimate: Schema.FiniteFromString }),
      output: Schema.Finite,
      resources: [quota.require({ tokens: "estimate", bytes: "estimate" })],
      run: ({ estimate }) => Effect.succeed(estimate),
    });

    const queue = yield* Assignments.makeQueue(Worker.make(fn)).pipe(
      Effect.provide(
        quota.layer(
          Resource.policy(({ candidate }) =>
            Query.from(candidate).select(({ demand }) => ({
              fits: Query.or(Query.lt(demand.tokens, 7), Query.lt(demand.bytes, 7)),
            })),
          ),
        ),
      ),
    );

    const engine = yield* RpcTest.makeClient(Control).pipe(Effect.provide(queue.layer));
    const wave = yield* queue.submit(fn, [{ estimate: 7 }]);
    yield* engine.Acquire().pipe(Effect.forkChild);
    const failure = yield* Effect.flip(wave.done);
    expect(failure).toMatchObject({ _tag: "EngineError", cause: { _tag: "Unschedulable" } });
  }),
);

it.effect("a same-name policy layer cannot silently replace the declared resource", () =>
  Effect.gen(function* () {
    const unrelated = Resource.make("Inference");
    const setup = Assignments.makeQueue(Worker.make(EmbeddingsLive));
    const exit = yield* Effect.exit(setup.pipe(Effect.provide(unrelated.layer())));

    expect(Exit.isFailure(exit) && exit.cause.toString()).toContain(
      "Conflicting resource declarations",
    );
  }),
);

it.effect("a shared budget requires a single resource declaration", () =>
  Effect.gen(function* () {
    const other = Fn.make("Other", {
      input: Schema.String,
      output: Schema.String,
      resources: [Resource.make("Inference")],
      run: Effect.succeed,
    });

    const setup = Assignments.makeQueue(Worker.make(EmbeddingsLive, other));
    const exit = yield* Effect.exit(setup.pipe(Effect.provide(InferenceLive)));

    expect(Exit.isFailure(exit) && exit.cause.toString()).toContain(
      "Conflicting resource declarations",
    );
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

    const queue = yield* Assignments.makeQueue(both).pipe(
      Effect.provide(
        Inference.layer(
          Resource.all(
            Resource.maxConcurrency(1),
            Resource.tokenBucket({
              limit: 4,
              window: 1034,
              tokens: (d) => d.tokens,
            }),
          ),
        ),
      ),
    );

    const engine = yield* RpcTest.makeClient(Control).pipe(Effect.provide(queue.layer));

    const wave = yield* queue.submit(embed, [row("a"), row("123456789")]);

    const first = yield* engine.Acquire();
    const otherWave = yield* queue.submit(other, [{ tokens: 2 }]);
    const waiting = yield* engine.Acquire().pipe(Effect.forkChild);
    yield* TestClock.adjust(200);
    yield* report(first.token, [1, 9]).pipe(Effect.flatMap(engine.Complete));
    yield* TestClock.adjust(316);
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    const second = yield* Fiber.join(waiting);
    expect(second.tag).toBe("Other");
    const reply = Exit.succeed([Result.succeed("x")]);
    const exit = yield* Schema.encodeEffect(exitCodec(other[RpcId]))(reply);
    yield* engine.Complete({ token: second.token, exit });
    const otherResults = yield* otherWave.done;
    const results = yield* wave.done;
    expect(otherResults).toEqual([{ _tag: "Succeeded", value: "x" }]);
    expect(results).toHaveLength(2);
  }),
);

it.effect(
  "oversized batches split before admission and only an impossible single input stops",
  () =>
    Effect.gen(function* () {
      const queue = yield* Assignments.makeQueue(worker).pipe(
        Effect.provide(
          Inference.layer(
            Resource.tokenBucket({
              limit: 2,
              window: 1000,
              tokens: (d) => d.tokens,
            }),
          ),
        ),
      );

      const engine = yield* RpcTest.makeClient(Control).pipe(Effect.provide(queue.layer));

      const oversized = yield* queue.submit(embed, [row("a"), row("123456789")]);
      const fits = yield* engine.Acquire();
      expect(fits.payload).toMatchObject({ inputs: [row("a")] });
      const impossible = yield* Effect.flip(oversized.done);
      expect(impossible).toMatchObject({ _tag: "EngineError" });
      expect(impossible.cause).toBeInstanceOf(Unschedulable);
      yield* report(fits.token, [1]).pipe(Effect.flatMap(engine.Complete));
      yield* TestClock.adjust(500);

      const wave = yield* queue.submit(embed, [row("12345"), row("x")]);
      const first = yield* engine.Acquire();
      expect(first.payload).toMatchObject({ inputs: [row("12345")] });
      yield* report(first.token, [5]).pipe(Effect.flatMap(engine.Complete));
      yield* TestClock.adjust(500);
      const second = yield* engine.Acquire();
      expect(second.payload).toMatchObject({ inputs: [row("x")] });
      yield* report(second.token, [1]).pipe(Effect.flatMap(engine.Complete));
      const results = yield* wave.done;

      expect(results).toEqual([
        { _tag: "Succeeded", value: [5] },
        { _tag: "Succeeded", value: [1] },
      ]);
    }),
);

it.effect(
  "hard limits override preference, and interrupting a waiter leaves queued and active work intact",
  () =>
    Effect.gen(function* () {
      const pool = Resource.make("Pool", { demand: Schema.Struct({ tokens: Schema.Finite }) });

      const single = Fn.make("Single", {
        input: Schema.Struct({ tokens: Schema.Finite }),
        output: Schema.Finite,
        resources: [pool, Inference],
        run: ({ tokens }) => Effect.succeed(tokens),
      });

      const queue = yield* Assignments.makeQueue(Worker.make(single)).pipe(
        Effect.provide(
          Layer.merge(
            Inference.layer(Resource.maxConcurrency(1)),
            pool.layer(
              Resource.policy(({ candidate }) =>
                Query.from(candidate).select(({ demand }) => ({
                  eligible: Query.lt(demand.tokens, 5),
                  score: demand.tokens,
                })),
              ),
            ),
          ),
        ),
      );

      const engine = yield* RpcTest.makeClient(Control).pipe(Effect.provide(queue.layer));

      const { done } = yield* queue.submit(
        single,
        [1, 9, 3].map((tokens) => ({ tokens })),
      );

      const wave = yield* done.pipe(Effect.forkChild);

      const first = yield* engine.Acquire();
      expect(first.payload).toMatchObject({ inputs: [{ tokens: 3 }] });
      yield* Fiber.interrupt(wave);
      const replacement = yield* queue.submit(single, [{ tokens: 2 }]);
      const waiting = yield* engine.Acquire().pipe(Effect.forkChild);
      yield* TestClock.adjust(100);
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* engine.Renew(first);
      const reply = Exit.succeed([Result.succeed(3)]);
      const exit = yield* Schema.encodeEffect(exitCodec(single[RpcId]))(reply);
      yield* engine.Complete({ token: first.token, exit });
      const renewal = yield* Effect.result(engine.Renew(first));
      expect(renewal).toEqual(Result.fail(StaleAssignment.make()));
      const next = yield* Fiber.join(waiting);
      expect(next.payload).toMatchObject({ inputs: [{ tokens: 2 }] });

      const second = yield* Schema.encodeEffect(exitCodec(single[RpcId]))(
        Exit.succeed([Result.succeed(2)]),
      );

      yield* engine.Complete({ token: next.token, exit: second });
      yield* replacement.done;
      const pending = yield* engine.Acquire();
      expect(pending.payload).toMatchObject({ inputs: [{ tokens: 1 }] });
    }),
);

it.effect(
  "acquisition waits until the exact eligibility deadline and breaks ties in FIFO order",
  () =>
    Effect.gen(function* () {
      const GPU = Resource.make("GPU");

      const fn = Fn.make("Render", {
        input: Schema.String,
        output: Schema.String,
        resources: [GPU],
        run: Effect.succeed,
      });

      const queue = yield* Assignments.makeQueue(Worker.make(fn)).pipe(
        Effect.provide(
          GPU.layer(
            Resource.policy(({ clock }) =>
              Query.from(clock).select(({ now }) => ({
                readyAt: Query.greatest(now, 713),
              })),
            ),
          ),
        ),
      );

      const engine = yield* RpcTest.makeClient(Control).pipe(Effect.provide(queue.layer));
      yield* queue.submit(fn, ["a", "b"]);
      const waiting = yield* engine.Acquire().pipe(Effect.forkChild);
      yield* TestClock.adjust(712);
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(1);
      const grant = yield* Fiber.join(waiting);
      expect(grant.payload).toMatchObject({ inputs: ["a"] });
    }),
);

// Hold a real policy result after SQLite has released the connection, before authorization.
function pauseFirstDecision() {
  const paused = Deferred.makeUnsafe<void>();
  const resume = Deferred.makeUnsafe<void>();
  let first = true;

  const Paused = Layer.effect(
    Database,
    Effect.map(Database, (db) =>
      Database.of({
        ...db,
        rows: (view, ...order) =>
          db.rows(view, ...order).pipe(
            Effect.tap(() => {
              if (first && "id" in view && view.id === "policy") {
                first = false;
                return Deferred.succeed(paused, undefined).pipe(
                  Effect.andThen(Deferred.await(resume)),
                );
              }

              return Effect.void;
            }),
          ),
      }),
    ),
  ).pipe(Layer.provide(Storage));

  return {
    storage: Paused,
    paused: Deferred.await(paused),
    resume: Deferred.succeed(resume, undefined),
  };
}

it.effect("two acquisitions observing the same free slot cannot both claim it", () =>
  Effect.gen(function* () {
    const { storage, paused, resume } = pauseFirstDecision();

    const queue = yield* Assignments.makeQueue(worker, storage).pipe(
      Effect.provide(Inference.layer(Resource.maxConcurrency(1))),
    );

    const engine = yield* RpcTest.makeClient(Control).pipe(Effect.provide(queue.layer));
    const wave = yield* queue.submit(embed, [row("a"), row("two")]);
    const slow = yield* engine.Acquire().pipe(Effect.forkChild);
    yield* paused;
    const fast = yield* engine.Acquire();
    yield* resume;
    yield* TestClock.adjust(1);
    expect(slow.pollUnsafe()).toBeUndefined();
    yield* report(fast.token, [1, 3]).pipe(Effect.flatMap(engine.Complete));
    const results = yield* wave.done;

    expect(results).toEqual([
      { _tag: "Succeeded", value: [1] },
      { _tag: "Succeeded", value: [3] },
    ]);

    yield* Fiber.interrupt(slow);
  }),
);

it.effect("a window closing during selection lets the next eligible batch run", () =>
  Effect.gen(function* () {
    const { storage, paused, resume } = pauseFirstDecision();

    const queue = yield* Assignments.makeQueue(worker, storage).pipe(
      Effect.provide(
        Inference.layer(
          Resource.policy(({ candidate, clock }) =>
            Query.from(clock)
              .crossJoin(candidate)
              .select(({ left, right }) => ({
                eligible: Query.or(Query.eq(right.demand.tokens, 2), Query.lt(left.now, 50)),
              })),
          ),
        ),
      ),
    );

    const engine = yield* RpcTest.makeClient(Control).pipe(Effect.provide(queue.layer));
    yield* queue.submit(embed, [row("a")]);
    yield* queue.submit(embed, [row("longer")]);
    const slot = yield* engine.Acquire().pipe(Effect.forkChild);
    yield* paused;
    yield* TestClock.adjust(50);
    yield* resume;
    const grant = yield* Fiber.join(slot);
    expect(grant.payload).toMatchObject({ inputs: [row("longer")] });
  }),
);

it.effect("the sliding window counts each batch once, even after completion", () =>
  Effect.gen(function* () {
    const queue = yield* makeQueue.pipe(
      Effect.provide(Inference.layer(Resource.maxRequests(2, "1 second"))),
    );

    const engine = yield* RpcTest.makeClient(Control).pipe(Effect.provide(queue.layer));

    for (const text of ["a", "b"]) {
      const batch = yield* queue.submit(embed, [row(text), row("xy")]);
      const grant = yield* engine.Acquire();
      yield* report(grant.token, [1, 2]).pipe(Effect.flatMap(engine.Complete));
      yield* batch.done;
      yield* TestClock.adjust(100);
    }

    const next = yield* queue.submit(embed, [row("c")]);
    const waiting = yield* engine.Acquire().pipe(Effect.forkChild);
    yield* TestClock.adjust(799);
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    const grant = yield* Fiber.join(waiting);
    yield* report(grant.token, [1]).pipe(Effect.flatMap(engine.Complete));
    yield* next.done;
  }),
);

it.effect("a batch consumes one slot and every logical token", () =>
  Effect.gen(function* () {
    const queue = yield* makeQueue.pipe(
      Effect.provide(
        Inference.layer(
          Resource.maxConcurrency(2),
          Resource.tokenBucket({ limit: 4, window: 1000, tokens: (d) => d.tokens }),
        ),
      ),
    );

    const engine = yield* RpcTest.makeClient(Control).pipe(Effect.provide(queue.layer));
    const batch = yield* queue.submit(embed, [row("12345"), row("a")]);
    const first = yield* engine.Acquire();
    const next = yield* queue.submit(embed, [row("b")]);
    const second = yield* engine.Acquire();
    const third = yield* queue.submit(embed, [row("c")]);
    const waiting = yield* engine.Acquire().pipe(Effect.forkChild);
    yield* report(second.token, [1]).pipe(Effect.flatMap(engine.Complete));
    yield* TestClock.adjust(249);
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    const last = yield* Fiber.join(waiting);
    expect(last.payload).toMatchObject({ inputs: [row("c")] });
    yield* report(first.token, [5, 1]).pipe(Effect.flatMap(engine.Complete));
    yield* report(last.token, [1]).pipe(Effect.flatMap(engine.Complete));
    yield* batch.done;
    yield* next.done;
    yield* third.done;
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

    const queue = yield* Assignments.makeQueue(Worker.make(task)).pipe(
      Effect.provide([FairShareLive, DocumentLockLive, PromptCacheLive]),
    );

    const engine = yield* RpcTest.makeClient(Control).pipe(Effect.provide(queue.layer));

    const inputs = [
      { organizationId: "a", documentId: "locked", prefix: "warm" },
      { organizationId: "a", documentId: "other", prefix: "warm" },
      { organizationId: "b", documentId: "locked", prefix: "warm" },
      { organizationId: "b", documentId: "cold", prefix: "cold" },
      { organizationId: "b", documentId: "hot", prefix: "warm" },
    ];

    yield* queue.submit(task, inputs);
    const first = yield* engine.Acquire();
    expect(first.payload).toMatchObject({ inputs: [inputs[0]] });
    const second = yield* engine.Acquire();
    expect(second.payload).toMatchObject({ inputs: [inputs[4]] });
    const third = yield* engine.Acquire();
    expect(third.payload).toMatchObject({ inputs: [inputs[1]] });

    const exit = yield* Exit.succeed([Result.succeed("locked")]).pipe(
      Schema.encodeEffect(exitCodec(task[RpcId])),
    );

    yield* engine.Complete({ token: first.token, exit });
    const fourth = yield* engine.Acquire();
    expect(fourth.payload).toMatchObject({ inputs: [inputs[2]] });
  }),
);
