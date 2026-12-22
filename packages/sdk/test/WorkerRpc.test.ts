import { expect, it } from "@effect/vitest";
import { Execution, Fn, Pipeline, Worker, WorkerHttp } from "@tractorbeam/sdk";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpEffect from "effect/http/HttpEffect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import {
  AnalyzeTrace,
  AnalyticsWorker,
  DecodeTrace,
  EmbedTrace,
  EmbeddingsLive,
  Investigations,
  Model,
} from "../../../examples/analytics/src/Analytics.ts";
import { Requirements } from "../src/internal/fn.ts";
import { RpcId, Handlers, Rpcs } from "../src/internal/worker.ts";
import * as WorkerProtocol from "../src/internal/workerProtocol.ts";

const assignmentIds = (size = 1) => ({
  physicalCallId: SecureRandom.uuidV4Unsafe(),
  attempts: Arr.makeBy(size, () => ({ logicalCallId: SecureRandom.uuidV4Unsafe(), attempt: 1 })),
});

it("a worker exposes only its chosen procedures and rejects duplicate names", () => {
  expect([...Worker.make(EmbeddingsLive)[Rpcs].requests.keys()]).toEqual(["EmbedTrace"]);

  expect([...AnalyticsWorker[Rpcs].requests.keys()]).toEqual([
    "DecodeTrace",
    "AnalyzeTrace",
    "EmbedTrace",
    "Investigations",
  ]);

  expect(() => Worker.make(AnalyzeTrace, AnalyzeTrace)).toThrow("unique");
});

it.effect(
  "workers declare batching and determinism independently and scope each physical call",
  () => {
    const released: string[] = [];

    const size = Fn.make("Size", {
      input: Schema.String,
      output: Schema.Int,
      run: (s) => Effect.succeed(s.length),
    });

    const batched = size.toLayer({
      deterministic: true,
      batch: { maxSize: 2, maxWait: "1 second" },
      run: (inputs) =>
        Effect.gen(function* () {
          const { physicalCallId } = yield* Execution;

          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              released.push(physicalCallId);
            }),
          );

          return inputs.map((s) => Result.succeed(s.length));
        }),
    });

    const one = Worker.make(size);
    const many = Worker.make(batched);

    const singlePolicy = Context.get(one[Rpcs].requests.get("Size")!.annotations, Requirements);
    const batchPolicy = Context.get(many[Rpcs].requests.get("Size")!.annotations, Requirements);
    expect(singlePolicy.batch).toBeUndefined();
    expect(singlePolicy.deterministic).toBe(false);
    expect(batchPolicy.batch?.maxSize).toBe(2);
    expect(batchPolicy.deterministic).toBe(true);

    return Effect.gen(function* () {
      const request = { ...assignmentIds(2), inputs: ["x", "four"] as const };
      const single = yield* RpcTest.makeClient(one[Rpcs]).pipe(Effect.provide(one[Handlers]));
      const batch = yield* RpcTest.makeClient(many[Rpcs]).pipe(Effect.provide(many[Handlers]));
      const replay = { ...assignmentIds(), inputs: ["x"] as const, results: [] };
      const replayed = yield* single.Size(replay);
      expect(replayed).toEqual([Result.succeed(1)]);
      expect(Schema.is(batched[RpcId].payloadSchema)(replay)).toBe(false);
      const suspended = [{ _tag: "Suspended", calls: [{ functionId: "Child", input: "x" }] }];
      expect(Schema.is(size.Live[RpcId].successSchema)(suspended)).toBe(true);
      expect(Schema.is(batched[RpcId].successSchema)(suspended)).toBe(false);
      const rejection = yield* Effect.flip(single.Size(request));
      const result = yield* batch.Size(request);
      expect(rejection).toMatchObject({ reason: "InvalidBatch" });
      expect(result).toEqual([Result.succeed(1), Result.succeed(4)]);
      expect(released).toEqual([request.physicalCallId]);
    });
  },
);

it.effect(
  "one outbound slot reports function failures separately from rejected batches over HTTP",
  () => {
    const worker = Worker.make(AnalyzeTrace, DecodeTrace);
    const protocol = WorkerProtocol.Control;
    const reports: unknown[] = [];
    const traces: string[] = [];
    const traceId = "0123456789abcdef0123456789abcdef";

    return Effect.gen(function* () {
      const jobs = [
        {
          tag: "DecodeTrace",
          payload: yield* Schema.encodeEffect(Schema.toCodecJson(DecodeTrace[RpcId].payloadSchema))(
            {
              ...assignmentIds(),
              inputs: [
                {
                  endpoint: "traces",
                  id: "e",
                  offset: 9007199254740993n,
                  event: "trace",
                  body: new TextEncoder().encode(
                    '{"id":"a","status":"failed","durationMs":5,"messages":"x"}',
                  ),
                },
              ] as const,
            },
          ),
        },
        { tag: "AnalyzeTrace", payload: { ...assignmentIds(), inputs: ["x"] as const } },
        { tag: "AnalyzeTrace", payload: { ...assignmentIds(2), inputs: ["x", "y"] as const } },
      ];

      const idle = yield* Deferred.make<void>();

      const engine = protocol.toLayer({
        Acquire: () =>
          reports.length === jobs.length
            ? Deferred.succeed(idle, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.sync(() => ({
                ...jobs[reports.length]!,
                parent: { traceId, spanId: "0123456789abcdef", sampled: true },
                token: `t${reports.length}`,
                renewAfterMs: 1000,
              })),
        Renew: () => Effect.die("unexpected renewal"),
        Complete: (report) =>
          Effect.gen(function* () {
            const job = jobs[Number(report.token.slice(1))]!;
            const rpc = worker[Rpcs].requests.get(job.tag)!;

            const exit = yield* Schema.decodeEffect(WorkerProtocol.exitCodec(rpc))(
              report.exit,
            ).pipe(Effect.orDie);

            reports.push({ token: report.token, exit });

            if (reports.length === 2) {
              return yield* WorkerProtocol.StaleAssignment.make();
            }
          }),
      });

      const http = yield* RpcServer.toHttpEffect(protocol).pipe(
        Effect.provide(Layer.merge(engine, RpcSerialization.layerJson)),
      );

      const serve = HttpEffect.toWebHandler(http);

      const slot = yield* Worker.run(worker).pipe(
        Effect.provide(WorkerHttp.layer({ url: "https://engine.example/rpc" })),
        Effect.provideService(FetchHttpClient.Fetch, (url, init) => serve(new Request(url, init))),
        Effect.provideService(Model, {
          classify: () =>
            Effect.gen(function* () {
              const span = yield* Effect.currentSpan.pipe(Effect.orDie);
              traces.push(span.traceId);
              return yield* Effect.fail({ _tag: "RateLimited" as const });
            }),
        }),
        Effect.forkChild,
      );

      yield* Deferred.await(idle);
      yield* Fiber.interrupt(slot);

      expect(traces).toEqual([traceId]);

      expect(reports).toEqual([
        {
          token: "t0",
          exit: Exit.succeed([
            Result.succeed({ id: "a", status: "failed", durationMs: 5, messages: "x" }),
          ]),
        },
        {
          token: "t1",
          exit: Exit.succeed([Result.fail({ _tag: "RateLimited" })]),
        },
        {
          token: "t2",
          exit: Exit.fail(WorkerProtocol.Rejected.make({ reason: "InvalidBatch" })),
        },
      ]);
    });
  },
);

it.effect("lost renewal and completion replies replay only the original control requests", () =>
  Effect.gen(function* () {
    const renewals: string[] = [];
    const reports: unknown[] = [];
    const runs: string[] = [];
    const release = yield* Deferred.make<void>();

    const worker = Worker.make(
      EmbedTrace.toLayer((text) =>
        Effect.gen(function* () {
          runs.push(text);
          yield* Deferred.await(release);
          return [text.length];
        }),
      ),
    );

    const protocol = WorkerProtocol.Control;

    const engine = protocol.toLayer({
      Acquire: () =>
        Effect.succeed({
          tag: "EmbedTrace",
          token: "claim",
          renewAfterMs: 1000,
          payload: { ...assignmentIds(), inputs: ["test"] as const },
        }),
      Renew: ({ token }) => Effect.sync(() => void renewals.push(token)),
      Complete: (report) => Effect.sync(() => void reports.push(report)),
    });

    const http = yield* RpcServer.toHttpEffect(protocol).pipe(
      Effect.provide(Layer.merge(engine, RpcSerialization.layerJson)),
    );

    const serve = HttpEffect.toWebHandler(http);

    const client = yield* RpcClient.make(protocol).pipe(
      Effect.provide(
        WorkerHttp.layerProtocol({ url: "https://engine.example/rpc" }).pipe(
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, (url, init) =>
        serve(new Request(url, init)).then((response) => {
          if (renewals.length === 1) {
            throw new Error("connection reset");
          }

          if (reports.length === 1) {
            return new Response(
              new ReadableStream({ start: (c) => c.error(new Error("lost body")) }),
            );
          }

          return response;
        }),
      ),
    );

    const invoke = yield* RpcTest.makeClient(worker[Rpcs], { flatten: true }).pipe(
      Effect.provide(worker[Handlers]),
    );

    const slot = yield* Effect.forkChild(WorkerProtocol.take(client, worker[Rpcs], invoke));
    yield* TestClock.adjust(1500);
    yield* Deferred.succeed(release, undefined);
    yield* TestClock.adjust(5000);
    yield* Fiber.join(slot);
    expect(runs).toEqual(["test"]);
    expect(renewals).toEqual(["claim", "claim"]);
    expect(reports).toEqual([{ token: "claim", exit: expect.anything() }, reports[0]]);
  }),
);

it.effect.each([
  { reply: Effect.never, error: "RpcClientError", requests: 3 },
  { reply: WorkerProtocol.InvalidCompletion.make(), error: "InvalidCompletion", requests: 1 },
  { reply: WorkerProtocol.StaleAssignment.make(), error: "StaleAssignment", requests: 1 },
])("completion returns $error after $requests request(s)", ({ reply, error, requests }) =>
  Effect.gen(function* () {
    const worker = Worker.make(EmbeddingsLive);
    const protocol = WorkerProtocol.Control;
    let attempts = 0;

    const engine = yield* RpcTest.makeClient(protocol).pipe(
      Effect.provide(
        protocol.toLayer({
          Acquire: () =>
            Effect.succeed({
              tag: "EmbedTrace",
              token: "claim",
              renewAfterMs: 1000,
              payload: { ...assignmentIds(), inputs: ["test"] as const },
            }),
          Renew: () => Effect.die("unexpected renewal"),
          Complete: () => {
            attempts++;
            return reply;
          },
        }),
      ),
    );

    const invoke = yield* RpcTest.makeClient(worker[Rpcs], { flatten: true }).pipe(
      Effect.provide(worker[Handlers]),
    );

    const slot = yield* WorkerProtocol.take(engine, worker[Rpcs], invoke).pipe(
      Effect.flip,
      Effect.forkChild,
    );

    yield* TestClock.adjust(3000);
    expect(slot.pollUnsafe()).toMatchObject({ _tag: "Success", value: { _tag: error } });
    expect(attempts).toBe(requests);
  }),
);

it.effect("a handler defect stays out of the completion RPC", () => {
  const worker = Worker.make(EmbedTrace.toLayer(() => Effect.die("private diagnostic")));
  const protocol = WorkerProtocol.Control;

  const handlers = protocol.toLayer({
    Acquire: () =>
      Effect.succeed({
        tag: "EmbedTrace",
        token: "claim",
        renewAfterMs: 100,
        payload: { ...assignmentIds(), inputs: ["test"] as const },
      }),
    Renew: () => Effect.die("unexpected renewal"),
    Complete: () => Effect.die("unexpected report"),
  });

  return Effect.gen(function* () {
    const engine = yield* RpcTest.makeClient(protocol);
    const invoke = yield* RpcTest.makeClient(worker[Rpcs], { flatten: true });
    const exit = yield* Effect.exit(WorkerProtocol.take(engine, worker[Rpcs], invoke));
    expect(Exit.findDefect(exit)).toEqual(Result.succeed("private diagnostic"));
  }).pipe(Effect.provide(Layer.merge(worker[Handlers], handlers)));
});

it.effect("a superseded assignment interrupts its handler without reporting a result", () => {
  const events: string[] = [];

  const worker = Worker.make(
    EmbedTrace.toLayer(() =>
      Effect.never.pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            events.push("interrupted");
          }),
        ),
      ),
    ),
  );

  const protocol = WorkerProtocol.Control;
  return Effect.gen(function* () {
    const engine = yield* RpcTest.makeClient(protocol);
    const invoke = yield* RpcTest.makeClient(worker[Rpcs], { flatten: true });

    const slot = yield* WorkerProtocol.take(engine, worker[Rpcs], invoke).pipe(
      Effect.flip,
      Effect.forkChild,
    );

    yield* TestClock.adjust(200);
    const failure = yield* Fiber.join(slot);
    expect(failure._tag).toBe("StaleAssignment");
    expect(events).toEqual(["claim", "claim", "interrupted"]);
  }).pipe(
    Effect.provide(
      Layer.merge(
        worker[Handlers],
        protocol.toLayer({
          Acquire: () =>
            Effect.succeed({
              tag: "EmbedTrace",
              token: "claim",
              renewAfterMs: 100,
              payload: { ...assignmentIds(), inputs: ["test"] as const },
            }),
          Renew: ({ token }) =>
            Effect.gen(function* () {
              events.push(token);

              if (events.length === 2) {
                return yield* WorkerProtocol.StaleAssignment.make();
              }
            }),
          Complete: () => Effect.die("stale completion"),
        }),
      ),
    ),
  );
});

it.effect("a Web handler hosts an implemented pipeline without a control client", () =>
  Effect.gen(function* () {
    const pipeline = Pipeline.make("Embeddings", {
      inboxes: [],
      functions: [EmbeddingsLive],
      outboxes: [],
    });

    const serve = yield* WorkerHttp.toWebHandler(pipeline);

    const client = yield* RpcClient.make(Worker.from(pipeline)[Rpcs]).pipe(
      Effect.provide(
        RpcClient.layerProtocolHttp({ url: "https://worker.example/rpc" }).pipe(
          Layer.provide(RpcSerialization.layerJson),
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, (url, init) => serve(new Request(url, init))),
    );

    const result = yield* client.EmbedTrace({ ...assignmentIds(2), inputs: ["a", "four"] });
    expect(result).toEqual([Result.succeed([1]), Result.succeed([4])]);
  }),
);

it.effect("a defective HTTP handler leaves an unrelated request in flight", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();

    const healthy = Fn.make("Healthy", {
      input: Schema.String,
      output: Schema.String,
      run: (text) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
          return text;
        }),
    });

    const broken = Fn.make("Broken", {
      input: Schema.String,
      output: Schema.String,
      run: () => Effect.die("handler defect"),
    });

    const worker = Worker.make(healthy, broken);
    const serve = yield* WorkerHttp.toWebHandler(worker);

    const client = yield* RpcClient.make(worker[Rpcs]).pipe(
      Effect.provide(
        WorkerHttp.layerProtocol({ url: "https://worker.example/rpc" }).pipe(
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, (url, init) => serve(new Request(url, init))),
    );

    const pending = yield* Effect.forkChild(client.Healthy({ ...assignmentIds(), inputs: ["ok"] }));
    yield* Deferred.await(started);
    const failure = yield* Effect.exit(client.Broken({ ...assignmentIds(), inputs: ["bad"] }));
    yield* Deferred.succeed(release, undefined);
    const result = yield* Fiber.join(pending);
    expect(Exit.isFailure(failure)).toBe(true);
    expect(result).toEqual([Result.succeed("ok")]);
  }),
);

it.effect("HTTP preserves ordered attempts and reports item and batch failures per input", () =>
  Effect.gen(function* () {
    const batch = assignmentIds(2);
    batch.attempts[0].attempt = 3;
    const executions: Execution["Service"][] = [];

    const lookup = Fn.make("Lookup", {
      input: Schema.String,
      output: Schema.Int,
      error: Schema.String,
      batch: { maxSize: 2, maxWait: "100 millis" },
      run: (inputs) =>
        Effect.gen(function* () {
          const execution = yield* Execution;
          executions.push(execution);

          if (inputs[0] === "offline") {
            return yield* Effect.fail("unavailable");
          }

          return inputs.map((input) =>
            input ? Result.succeed(input.length) : Result.fail("missing"),
          );
        }),
    });

    const worker = Worker.make(lookup);
    const serve = yield* WorkerHttp.toWebHandler(worker);

    const client = yield* RpcClient.make(worker[Rpcs]).pipe(
      Effect.provide(
        RpcClient.layerProtocolHttp({ url: "https://worker.example/rpc" }).pipe(
          Layer.provide(RpcSerialization.layerJson),
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, (url, init) => serve(new Request(url, init))),
    );

    const mixed = yield* client.Lookup({ ...batch, inputs: ["", "abc"] });
    expect(mixed).toEqual([Result.fail("missing"), Result.succeed(3)]);
    expect(executions).toEqual([batch]);
    const offline = yield* client.Lookup({ ...assignmentIds(2), inputs: ["offline", "abc"] });
    expect(offline).toEqual([Result.fail("unavailable"), Result.fail("unavailable")]);
  }),
);

it.effect("HTTP push and a forwarding slot invoke the same physical batch", () => {
  const batches: (readonly string[])[] = [];
  const traceId = "fedcba9876543210fedcba9876543210";
  const traces: string[] = [];

  const embed = EmbedTrace.toLayer({
    batch: { maxSize: 2, maxWait: "100 millis" },
    run: (texts) =>
      Effect.gen(function* () {
        const span = yield* Effect.currentSpan.pipe(Effect.orDie);
        traces.push(span.traceId);
        batches.push(texts);
        return texts.map((text) => Result.succeed([text.length]));
      }),
  });

  const worker = Worker.make(
    DecodeTrace,
    AnalyzeTrace,
    embed,
    Investigations.toLayer(({ changes }) =>
      Effect.sync(() => {
        expect(changes[0]).toEqual({
          _tag: "Remove",
          row: { traceId: "t1", category: "timeout", severity: 3 },
        });
      }),
    ),
  );

  return Effect.gen(function* () {
    const http = yield* WorkerHttp.toHttpEffect(worker);

    // HttpEffect skips incoming trace extraction with its default no-export tracer.
    const tracer = Tracer.make({ span: (options) => new Tracer.NativeSpan(options) });

    const serve = HttpEffect.toWebHandlerWith<never, Effect.Services<typeof http>>(
      Context.make(Tracer.Tracer, tracer),
    )(http);

    const Transport = RpcClient.layerProtocolHttp({ url: "https://worker.example/rpc" }).pipe(
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(FetchHttpClient.layer),
    );

    const client = yield* RpcClient.make(worker[Rpcs]).pipe(
      Effect.provide(Transport),
      Effect.provideService(FetchHttpClient.Fetch, (url, init) => serve(new Request(url, init))),
    );

    const batch = assignmentIds(2);
    const pushed = yield* client.EmbedTrace({ ...batch, inputs: ["one", "longer"] });
    expect(pushed).toEqual([Result.succeed([3]), Result.succeed([6])]);

    const protocol = WorkerProtocol.Control;

    const invoke = yield* RpcClient.make(worker[Rpcs], { flatten: true }).pipe(
      Effect.provide(Transport),
      Effect.provideService(FetchHttpClient.Fetch, (url, init) => serve(new Request(url, init))),
    );

    const engine = yield* RpcTest.makeClient(protocol).pipe(
      Effect.provide(
        protocol.toLayer({
          Acquire: () =>
            Effect.succeed({
              token: "forward",
              parent: { traceId, spanId: "fedcba9876543210", sampled: true },
              renewAfterMs: 1000,
              tag: "EmbedTrace",
              payload: { ...assignmentIds(2), inputs: ["hello", "x"] as const },
            }),
          Renew: () => Effect.die("unexpected renewal"),
          Complete: (report) =>
            Effect.gen(function* () {
              expect(report.token).toBe("forward");

              const exit = yield* Schema.decodeEffect(WorkerProtocol.exitCodec(embed[RpcId]))(
                report.exit,
              ).pipe(Effect.orDie);

              expect(exit).toEqual(Exit.succeed([Result.succeed([5]), Result.succeed([1])]));
            }),
        }),
      ),
    );

    yield* WorkerProtocol.take(engine, worker[Rpcs], invoke);
    expect(traces[1]).toBe(traceId);

    const rejected = yield* Effect.flip(
      client.EmbedTrace({
        ...assignmentIds(3),
        inputs: ["a", "b", "c"],
      }),
    );

    expect(rejected).toMatchObject({ _tag: "Rejected", reason: "InvalidBatch" });

    const attempt = assignmentIds().attempts[0];

    for (const attempts of [[attempt], [attempt, { ...attempt, attempt: 2 }]] as const) {
      const invalid = yield* Effect.flip(
        client.EmbedTrace({ ...assignmentIds(), attempts, inputs: ["a", "b"] }),
      );

      expect(invalid).toMatchObject({ _tag: "Rejected", reason: "InvalidBatch" });
    }

    expect(batches).toEqual([
      ["one", "longer"],
      ["hello", "x"],
    ]);

    const failed = yield* client.AnalyzeTrace({ ...assignmentIds(), inputs: ["trace"] });
    expect(failed).toEqual([Result.fail({ _tag: "RateLimited" })]);
    const trace = { id: "t1", status: "failed", durationMs: 42, messages: "hi" };

    const decoded = yield* client.DecodeTrace({
      ...assignmentIds(),
      inputs: [
        {
          id: "event",
          endpoint: "traces",
          event: "trace",
          offset: 9007199254740993n,
          body: new TextEncoder().encode(
            '{"id":"t1","status":"failed","durationMs":42,"messages":"hi"}',
          ),
        },
      ],
    });

    expect(decoded).toEqual([Result.succeed(trace)]);

    const sent = yield* client.Investigations({
      ...assignmentIds(),
      inputs: [
        {
          deliveryId: "d1",
          changes: [{ _tag: "Remove", row: { traceId: "t1", category: "timeout", severity: 3 } }],
        },
      ],
    });

    expect(sent).toEqual([Result.succeed(undefined)]);

    const delivery = { deliveryId: "d2", changes: [] };
    const rpc = Investigations[RpcId];

    expect(
      Schema.is(rpc.payloadSchema)({ ...assignmentIds(), inputs: [delivery], results: [] }),
    ).toBe(false);

    expect(
      Schema.is(rpc.successSchema)([
        { _tag: "Suspended", calls: [{ functionId: "Child", input: "x" }] },
      ]),
    ).toBe(false);

    const rejectedWrite = yield* Effect.flip(
      client.Investigations({ ...assignmentIds(2), inputs: [delivery, delivery] }),
    );

    expect(rejectedWrite).toMatchObject({ reason: "InvalidBatch" });
  }).pipe(
    Effect.provideService(Model, {
      classify: () => Effect.fail({ _tag: "RateLimited" as const }),
    }),
  );
});

it.effect("workers reject incompatible structural batch keys before invoking user code", () => {
  const grouped = Fn.make("Grouped", {
    input: Schema.Struct({ model: Schema.String, org: Schema.String }),
    output: Schema.String,
    batch: { maxSize: 2, maxWait: "100 millis", key: ["model", "org"] },
    run: () => Effect.die("incompatible batch"),
  });

  return Effect.gen(function* () {
    const client = yield* RpcTest.makeClient(Worker.make(grouped)[Rpcs]);

    const mixed = yield* Effect.flip(
      client.Grouped({
        ...assignmentIds(2),
        inputs: [
          { model: "a", org: "1" },
          { model: "a", org: "2" },
        ],
      }),
    );

    expect(mixed).toMatchObject({ _tag: "Rejected", reason: "InvalidBatch" });
  }).pipe(Effect.provide(grouped.Live));
});

it.effect("a partial response cannot silently shift the logical result mapping", () =>
  Effect.gen(function* () {
    const group = RpcGroup.make(EmbedTrace[RpcId]);
    const client = yield* RpcTest.makeClient(group);

    const failure = yield* Effect.flip(
      client.EmbedTrace({ ...assignmentIds(2), inputs: ["a", "bc"] }),
    );

    expect(failure).toMatchObject({ _tag: "Rejected", reason: "WrongResultCount" });
  }).pipe(
    Effect.provide(
      EmbedTrace.toLayer({
        batch: { maxSize: 2, maxWait: "100 millis" },
        run: () => Effect.succeed([Result.succeed([2])]),
      }),
    ),
  ),
);
