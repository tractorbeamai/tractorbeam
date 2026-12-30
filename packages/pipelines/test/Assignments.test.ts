import { expect, it } from "@effect/vitest";
import { Fn, Inbox, Pipeline, Query, Resource, View, Worker } from "@tractorbeam/pipelines";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { layerAssignments, unschedulable } from "../src/internal/local/engine.ts";
import { Storage as Stored } from "../src/internal/storage/storage.ts";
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
  DocumentLock,
  PromptCache,
} from "./scheduling.ts";
import { Storage } from "./sqlite.ts";

const worker = Worker.make(EmbeddingsLive);
const embed = EmbeddingsLive.definition;
const makeQueue = Assignments.makeQueue(worker);
const row = (text: string) => ({ text, estimatedTokens: Math.ceil(text.length / 4) });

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
          .unnest((p) => ({ member: p.members }))
          .select((p) => ({ attempt: p.member.attempt })),
      );

      expect(rows).toEqual([{ id: 5 }]);
      expect(attempts).toEqual(Array(3).fill({ attempt: 1 }));
    }).pipe(Effect.provide(pipeline.layer), Effect.provideContext(host));
  }),
);

const report = (token: string, sizes: number[]) =>
  Effect.gen(function* () {
    const reply = Exit.succeed({
      replies: sizes.map((n) => Result.succeed([n])),
      usage: [],
    });

    const exit = yield* Schema.encodeEffect(exitCodec(EmbeddingsLive[RpcId]))(reply);

    return { token, exit };
  });

it.effect("a singleton batch rejects suspension without losing the assignment", () =>
  Effect.gen(function* () {
    const queue = yield* makeQueue.pipe(Effect.provide(InferenceLive));
    const client = queue.client;
    const wave = yield* queue.submit(embed, [row("one")]);
    const { token } = yield* client.Acquire();

    const exit = yield* Schema.encodeEffect(exitCodec(EmbeddingsLive.definition[RpcId]))(
      Exit.succeed({
        replies: [{ _tag: "Suspended", requests: [{ functionId: "Child", input: "one" }] }],
        usage: [],
      }),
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
      const retrying = Fn.make("EmbedTrace", {
        input: embed.input,
        output: embed.output,
        retry: { maxAttempts: 2 },
        resources: (row) => [Inference.request({ tokens: row.estimatedTokens })],
        run: ({ text }) => Effect.succeed([text.length]),
      });

      const queue = yield* Assignments.makeQueue(Worker.make(retrying)).pipe(
        Effect.provide(
          Inference.layer(
            Resource.tokenBucket({ limit: 1, window: 80_000, tokens: (d) => d.tokens }),
          ),
        ),
      );

      const engine = queue.client;

      const wave = yield* queue.submit(retrying, [row("one")]);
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
      expect(original.members[0].attempt).toBe(1);
      expect(replacement.physicalCallId).not.toBe(original.physicalCallId);

      expect(second.payload).toMatchObject({
        inputs: original.inputs,
        members: [{ logicalCallId: original.members[0].logicalCallId, attempt: 2 }],
      });

      const shifted = yield* report(second.token, [3, 4]).pipe(
        Effect.flatMap(engine.Complete),
        Effect.flip,
      );

      expect(shifted).toEqual(InvalidCompletion.make());
      const reply = yield* report(second.token, [3]);
      yield* engine.Complete(reply);
      const results = yield* wave.done;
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
    const engine = queue.client;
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

it.effect("one decoded estimate can supply two request fields", () =>
  Effect.gen(function* () {
    const quota = Resource.make("Quota", {
      request: Schema.Struct({ tokens: Schema.FiniteFromString, bytes: Schema.Finite }),
    });

    const fn = Fn.make("Count", {
      input: Schema.Struct({ estimate: Schema.FiniteFromString }),
      output: Schema.Finite,
      resources: ({ estimate }) => [
        quota.request({ tokens: estimate, bytes: Query.mul(estimate, 2) }),
      ],
      run: ({ estimate }) => Effect.succeed(estimate),
    });

    const queue = yield* Assignments.makeQueue(Worker.make(fn)).pipe(
      Effect.provide(
        quota.layer(
          Resource.policy(({ batch }) =>
            Query.from(batch).select(({ request }) => ({
              fits: Query.or(Query.lt(request.tokens, 7), Query.lt(request.bytes, 14)),
            })),
          ),
        ),
      ),
    );

    const engine = queue.client;
    const wave = yield* queue.submit(fn, [{ estimate: 7 }]);
    yield* engine.Acquire().pipe(Effect.forkChild);
    const failure = yield* Effect.flip(wave.done);
    expect(failure).toMatchObject({ reason: { _tag: "Stopped", reason: unschedulable } });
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

      const engine = queue.client;

      const invalid = yield* Effect.flip(
        queue.submit(embed, [row("valid"), { text: "bad", estimatedTokens: NaN }]),
      );

      expect(invalid).toMatchObject({ _tag: "EngineError", cause: { _tag: "SchemaError" } });

      const oversized = yield* queue.submit(embed, [row("a"), row("123456789")]);
      const fits = yield* engine.Acquire();
      expect(fits.payload).toMatchObject({ inputs: [row("a")] });
      const impossible = yield* Effect.flip(oversized.done);
      expect(impossible).toMatchObject({ reason: { _tag: "Stopped", reason: unschedulable } });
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
      const pool = Resource.make("Pool", { request: Schema.Struct({ tokens: Schema.Finite }) });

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
              Resource.policy(({ batch }) =>
                Query.from(batch).select(({ request }) => ({
                  eligible: Query.lt(request.tokens, 5),
                  score: request.tokens,
                })),
              ),
            ),
          ),
        ),
      );

      const engine = queue.client;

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
      const reply = Exit.succeed({ replies: [Result.succeed(3)], usage: [] });
      const exit = yield* Schema.encodeEffect(exitCodec(single[RpcId]))(reply);
      yield* engine.Complete({ token: first.token, exit });
      const renewal = yield* Effect.result(engine.Renew(first));
      expect(renewal).toEqual(Result.fail(StaleAssignment.make()));
      const next = yield* Fiber.join(waiting);
      expect(next.payload).toMatchObject({ inputs: [{ tokens: 2 }] });

      const second = yield* Schema.encodeEffect(exitCodec(single[RpcId]))(
        Exit.succeed({ replies: [Result.succeed(2)], usage: [] }),
      );

      yield* engine.Complete({ token: next.token, exit: second });
      yield* replacement.done;
      const pending = yield* engine.Acquire();
      expect(pending.payload).toMatchObject({ inputs: [{ tokens: 1 }] });
    }),
);

// Hold a real policy result after SQLite has released the connection, before authorization.
function pauseFirstDecision() {
  const paused = Deferred.makeUnsafe<void>();
  const resume = Deferred.makeUnsafe<void>();
  let first = true;

  const Paused = Layer.effect(
    Stored,
    Effect.map(Stored, (stored) =>
      Stored.of({
        ...stored,
        listRows: (view) =>
          stored.listRows(view).pipe(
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

    const engine = queue.client;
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
          Resource.policy(({ batch, clock }) =>
            Query.from(clock)
              .crossJoin(batch)
              .select(({ left, right }) => ({
                eligible: Query.or(Query.eq(right.request.tokens, 2), Query.lt(left.now, 50)),
              })),
          ),
        ),
      ),
    );

    const engine = queue.client;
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

    const engine = queue.client;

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

it.effect("a batch consumes one slot and charges every token against the shared budget", () =>
  Effect.gen(function* () {
    const other = Fn.make("Other", {
      input: Schema.Struct({ tokens: Schema.Finite }),
      output: Schema.String,
      resources: [Inference],
      run: () => Effect.succeed("x"),
    });

    const queue = yield* Assignments.makeQueue(Worker.make(EmbeddingsLive, other)).pipe(
      Effect.provide(
        Inference.layer(
          Resource.all(
            Resource.maxConcurrency(2),
            Resource.tokenBucket({ limit: 4, window: 1034, tokens: (d) => d.tokens }),
          ),
        ),
      ),
    );

    const engine = queue.client;
    const batch = yield* queue.submit(embed, [row("12345"), row("a")]);
    const first = yield* engine.Acquire();
    const next = yield* queue.submit(embed, [row("b")]);
    const second = yield* engine.Acquire();
    const third = yield* queue.submit(other, [{ tokens: 2 }]);
    const waiting = yield* engine.Acquire().pipe(Effect.forkChild);
    yield* TestClock.adjust(200);
    yield* report(second.token, [1]).pipe(Effect.flatMap(engine.Complete));
    yield* TestClock.adjust(316);
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    const last = yield* Fiber.join(waiting);
    expect(last).toMatchObject({ tag: "Other", payload: { inputs: [{ tokens: 2 }] } });
    yield* report(first.token, [5, 1]).pipe(Effect.flatMap(engine.Complete));

    const exit = yield* Schema.encodeEffect(exitCodec(other[RpcId]))(
      Exit.succeed({ replies: [Result.succeed("x")], usage: [] }),
    );

    yield* engine.Complete({ token: last.token, exit });
    yield* batch.done;
    yield* next.done;
    const results = yield* third.done;
    expect(results).toEqual([{ _tag: "Succeeded", value: "x" }]);
  }),
);

// Stryker skips mutants that only run while a module loads. Build policies inside the tests.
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
      Effect.provide([
        FairShare.layer(Resource.fairShare((d) => d.organizationId)),
        DocumentLock.layer(Resource.exclusive((d) => d.documentId)),
        PromptCache.layer(Resource.prefixAffinity((d) => d.prefix, "1 minute")),
      ]),
    );

    const engine = queue.client;

    const inputs = [
      { organizationId: "a", documentId: "locked", prefix: "warm" },
      { organizationId: "a", documentId: "other", prefix: "warm" },
      { organizationId: "a", documentId: "extra", prefix: "warm" },
      { organizationId: "b", documentId: "locked", prefix: "warm" },
      { organizationId: "b", documentId: "cold", prefix: "cold" },
      { organizationId: "b", documentId: "hot", prefix: "warm" },
    ];

    yield* queue.submit(task, inputs);
    const first = yield* engine.Acquire();
    expect(first.payload).toMatchObject({ inputs: [inputs[0]] });
    const second = yield* engine.Acquire();
    expect(second.payload).toMatchObject({ inputs: [inputs[5]] });
    const third = yield* engine.Acquire();
    expect(third.payload).toMatchObject({ inputs: [inputs[1]] });

    const exit = yield* Exit.succeed({ replies: [Result.succeed("locked")], usage: [] }).pipe(
      Schema.encodeEffect(exitCodec(task[RpcId])),
    );

    yield* engine.Complete({ token: first.token, exit });
    // No time elapsed. B still gets the next turn ahead of A's earlier queued input.
    const fourth = yield* engine.Acquire();
    expect(fourth.payload).toMatchObject({ inputs: [inputs[3]] });
  }),
);

const Keyed = Resource.make("Keyed", { request: Schema.Struct({ key: Schema.String }) });

it.effect.each([
  {
    rule: "fairShare never mixes tenants",
    policy: () => Keyed.layer(Resource.fairShare((d) => d.key)),
    keys: ["a", "a", "b", "c"],
    batches: [["a", "a"], ["b"], ["c"]],
  },
  {
    rule: "exclusive never repeats a key",
    policy: () => Keyed.layer(Resource.exclusive((d) => d.key)),
    keys: ["a", "b", "c", "c"],
    batches: [["a", "b"], ["c"]],
  },
])("$rule within a batch", ({ policy, keys, batches }) =>
  Effect.gen(function* () {
    const task = Fn.make("Task", {
      input: Schema.Struct({ key: Schema.String, id: Schema.Int }),
      output: Schema.Int,
      resources: ({ key }) => [Keyed.request({ key })],
      batch: { maxSize: 2, maxWait: 0 },
      run: (rows) => Effect.succeed(rows.map(({ id }) => Result.succeed(id))),
    });

    const queue = yield* Assignments.makeQueue(Worker.make(task)).pipe(Effect.provide(policy()));

    yield* queue.submit(
      task,
      keys.map((key, id) => ({ key, id })),
    );

    for (const batch of batches) {
      const grant = yield* queue.client.Acquire();
      expect(grant.payload).toMatchObject({ inputs: batch.map((key) => ({ key })) });
    }
  }),
);

it.effect("a token bucket refuses a negative charge that its batch would hide", () =>
  Effect.gen(function* () {
    const queue = yield* Assignments.makeQueue(worker).pipe(
      Effect.provide(
        Inference.layer(Resource.tokenBucket({ limit: 2, window: 1000, tokens: (d) => d.tokens })),
      ),
    );

    const refund = { text: "refund", estimatedTokens: -1 };
    const charge = { text: "charge", estimatedTokens: 2 };
    const wave = yield* queue.submit(embed, [refund, charge]);
    const grant = yield* queue.client.Acquire();
    expect(grant.payload).toMatchObject({ inputs: [charge] });
    const failure = yield* Effect.flip(wave.done);
    expect(failure).toMatchObject({ reason: { _tag: "Stopped", reason: unschedulable } });
  }),
);

it.effect("prefix affinity favors the batch with the larger share of warm prefixes", () =>
  Effect.gen(function* () {
    const task = Fn.make("Task", {
      input: Schema.Struct({ prefix: Schema.String, id: Schema.Int }),
      output: Schema.Int,
      resources: ({ prefix }) => [PromptCache.request({ prefix })],
      batch: { maxSize: 2, maxWait: 0 },
      run: (rows) => Effect.succeed(rows.map(({ id }) => Result.succeed(id))),
    });

    const queue = yield* Assignments.makeQueue(Worker.make(task)).pipe(
      Effect.provide(PromptCache.layer(Resource.prefixAffinity((d) => d.prefix, "1 minute"))),
    );

    yield* queue.submit(task, [{ prefix: "warm", id: 0 }]);
    yield* queue.client.Acquire();

    // The first batch is older but half cold. The second has one input, and it's warm.
    yield* queue.submit(task, [
      { prefix: "warm", id: 1 },
      { prefix: "cold", id: 2 },
      { prefix: "warm", id: 3 },
    ]);

    const next = yield* queue.client.Acquire();
    expect(next.payload).toMatchObject({ inputs: [{ prefix: "warm", id: 3 }] });
  }),
);
