import { expect, it } from "@effect/vitest";
import { Execution, Fn, Pipeline, Resource, Worker, WorkerHttp } from "@tractorbeam/pipelines";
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
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import {
  AnalyzeTrace,
  DecodeTrace,
  EmbedTrace,
  EmbeddingsLive,
  Investigations,
  Model,
} from "../../../examples/analytics/src/Analytics.ts";
import { Client } from "../src/internal/worker/outbound.ts";
import { Rejected } from "../src/internal/worker/protocol.ts";
import * as WorkerProtocol from "../src/internal/worker/protocol.ts";
import { remoteHandlers, RpcId, Rpcs } from "../src/internal/worker/worker.ts";

const assignmentIds = (size = 1) => ({
  physicalCallId: SecureRandom.uuidV4Unsafe(),
  members: Arr.makeBy(size, () => ({ logicalCallId: SecureRandom.uuidV4Unsafe(), attempt: 1 })),
});

it("workers reject duplicate procedure names", () => {
  expect(() => Worker.make(AnalyzeTrace, AnalyzeTrace)).toThrow(/unique/);
});

const claim = () =>
  Effect.succeed({
    tag: "EmbedTrace",
    token: "claim",
    renewAfterMs: 1000,
    payload: { ...assignmentIds(), inputs: ["test"] as const },
  });

type ControlHandlers = Layer.Success<ReturnType<typeof WorkerProtocol.Control.toLayer>>;

const engineHttp = Effect.fnUntraced(function* (engine: Layer.Layer<ControlHandlers>) {
  const http = yield* RpcServer.toHttpEffect(WorkerProtocol.Control).pipe(
    Effect.provide(Layer.merge(engine, RpcSerialization.layerJson)),
  );

  const serve = HttpEffect.toWebHandler(http);
  const fetch: typeof globalThis.fetch = (url, init) => serve(new Request(url, init));
  return fetch;
});

const Outbound = WorkerHttp.layer({ url: "https://engine.example/rpc" });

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

      const serve = yield* engineHttp(engine);

      const slot = yield* Worker.run(worker).pipe(
        Effect.provide(Outbound),
        Effect.provideService(FetchHttpClient.Fetch, serve),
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
          exit: Exit.succeed({
            replies: [Result.succeed({ id: "a", status: "failed", durationMs: 5, messages: "x" })],
            usage: [],
          }),
        },
        {
          token: "t1",
          exit: Exit.succeed({ replies: [Result.fail({ _tag: "RateLimited" })], usage: [] }),
        },
        {
          token: "t2",
          exit: Exit.fail(Rejected.make({ reason: "InvalidBatch" })),
        },
      ]);
    });
  },
);

it.effect.each(["dropped", "503"])(
  "lost renewal and completion replies replay only the original control requests: %s",
  (loss) =>
    Effect.gen(function* () {
      const renewals: string[] = [];
      const reports: unknown[] = [];
      const runs: string[] = [];
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();

      const worker = Worker.make(
        EmbedTrace.toLayer((text) =>
          Effect.gen(function* () {
            runs.push(text);
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
            return [text.length];
          }),
        ),
      );

      const idle = yield* Deferred.make<void>();

      const engine = WorkerProtocol.Control.toLayer({
        Acquire: () =>
          reports.length
            ? Deferred.succeed(idle, undefined).pipe(Effect.andThen(Effect.never))
            : claim(),
        Renew: ({ token }) => Effect.sync(() => void renewals.push(token)),
        Complete: (report) => Effect.sync(() => void reports.push(report)),
      });

      const serve = yield* engineHttp(engine);

      const slot = yield* Worker.run(worker).pipe(
        Effect.provide(Outbound),
        Effect.provideService(FetchHttpClient.Fetch, (url, init) =>
          serve(url, init).then((response) => {
            const lost = renewals.length === 1 || reports.length === 1;

            if (lost && loss === "503") {
              return new Response("Unavailable", { status: 503 });
            }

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
        Effect.forkChild,
      );

      yield* Deferred.await(started);
      yield* TestClock.adjust(1500);
      yield* Deferred.succeed(release, undefined);
      yield* TestClock.adjust(5000);
      yield* Deferred.await(idle);
      yield* Fiber.interrupt(slot);
      expect(runs).toEqual(["test"]);
      expect(renewals).toEqual(["claim", "claim"]);
      expect(reports).toEqual([{ token: "claim", exit: expect.anything() }, reports[0]]);
    }),
);

it.effect.each([
  { acquire: claim, reply: Effect.never, error: "RpcClientError", requests: 3 },
  {
    acquire: claim,
    reply: WorkerProtocol.InvalidCompletion.make(),
    error: "InvalidCompletion",
    requests: 1,
  },
  {
    acquire: () => Effect.map(claim(), (job) => ({ ...job, tag: "AnalyzeTrace" })),
    reply: Effect.void,
    error: "UnknownProcedure",
    requests: 0,
  },
  {
    acquire: () =>
      Effect.map(claim(), (job) => ({ ...job, payload: { ...job.payload, results: [] } })),
    reply: Effect.void,
    error: "SchemaError",
    requests: 0,
  },
])(
  "the slot stops with $error after $requests completion request(s)",
  ({ acquire, reply, error, requests }) =>
    Effect.gen(function* () {
      let attempts = 0;

      const serve = yield* engineHttp(
        WorkerProtocol.Control.toLayer({
          Acquire: acquire,
          Renew: () => Effect.die("unexpected renewal"),
          Complete: () => {
            attempts++;
            return reply;
          },
        }),
      );

      const slot = yield* Worker.run(Worker.make(EmbeddingsLive)).pipe(
        Effect.provide(Outbound),
        Effect.provideService(FetchHttpClient.Fetch, serve),
        Effect.flip,
        Effect.forkChild,
      );

      yield* TestClock.adjust(3000);
      expect(slot.pollUnsafe()).toMatchObject({ _tag: "Success", value: { _tag: error } });
      expect(attempts).toBe(requests);
    }),
);

it.effect("worker replies retain recorded usage on failure, suspension and defect", () => {
  const meter = Resource.make("Meter", { usage: Schema.Struct({ pages: Schema.Int }) });
  const child = Fn.make("Child", { input: Schema.String, output: Schema.String });

  const measured = Fn.make("Measured", {
    input: Schema.String,
    output: Schema.String,
    error: Schema.String,
    resources: [meter],
    run: Effect.fnUntraced(function* (input) {
      yield* meter.recordUsage({ pages: 2 });

      if (input === "fail") {
        return yield* Effect.fail("failed");
      }

      if (input === "die") {
        return yield* Effect.die("private diagnostic");
      }

      return yield* child(input);
    }),
  });

  return Effect.gen(function* () {
    const client = yield* RpcTest.makeClient(Worker.make(measured)[Rpcs]);

    const codec = measured.Live[RpcId].successSchema.pipe(
      Schema.toCodecJson,
      Schema.fromJsonString,
    );

    const run = Effect.fnUntraced(function* (input: string) {
      const reply = yield* client.Measured({
        ...assignmentIds(),
        inputs: [input],
      });

      const encoded = yield* Schema.encodeEffect(codec)(reply);
      expect(encoded).not.toContain("private diagnostic");
      const decoded = yield* Schema.decodeEffect(codec)(encoded);
      return WorkerProtocol.unpack(decoded);
    });

    const usage = [{ resource: "Meter", amount: { pages: 2 } }];
    const failure = yield* run("fail");
    const suspended = yield* run("suspend");
    const defect = yield* run("die");

    expect(failure).toMatchObject({
      _tag: "Replied",
      replies: [Result.fail("failed")],
      usage,
    });

    expect(suspended).toMatchObject({
      _tag: "Replied",
      replies: [{ _tag: "Suspended", requests: [{ functionId: "Child", input: "suspend" }] }],
      usage,
    });

    expect(defect).toMatchObject({ _tag: "Rejected", usage });
  }).pipe(Effect.provide(remoteHandlers(Worker.make(measured))));
});

it.effect("a worker reports a handler defect without its details and takes more work", () => {
  const worker = Worker.make(EmbedTrace.toLayer(() => Effect.die("private diagnostic")));
  return Effect.gen(function* () {
    const reports: unknown[] = [];
    const idle = yield* Deferred.make<void>();

    const serve = yield* engineHttp(
      WorkerProtocol.Control.toLayer({
        Acquire: () =>
          reports.length === 2
            ? Deferred.succeed(idle, undefined).pipe(Effect.andThen(Effect.never))
            : claim(),
        Renew: () => Effect.die("unexpected renewal"),
        Complete: ({ exit }) => Effect.sync(() => void reports.push(exit)),
      }),
    );

    const slot = yield* Worker.run(worker).pipe(
      Effect.provide(Outbound),
      Effect.provideService(FetchHttpClient.Fetch, serve),
      Effect.forkChild,
    );

    yield* Deferred.await(idle);
    yield* Fiber.interrupt(slot);
    const report = { _tag: "Success", value: { defect: true, usage: [] } };
    expect(reports).toEqual([report, report]);
  });
});

it.effect("a superseded assignment interrupts its handler without reporting a result", () => {
  const events: string[] = [];
  const started = Deferred.makeUnsafe<void>();

  const worker = Worker.make(
    EmbedTrace.toLayer(() =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            events.push("interrupted");
          }),
        ),
      ),
    ),
  );

  return Effect.gen(function* () {
    const idle = yield* Deferred.make<void>();

    const client = yield* RpcTest.makeClient(WorkerProtocol.Control).pipe(
      Effect.provide(
        WorkerProtocol.Control.toLayer({
          Acquire: () =>
            events.length
              ? Deferred.succeed(idle, undefined).pipe(Effect.andThen(Effect.never))
              : claim(),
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
    );

    const slot = yield* Worker.run(worker).pipe(
      Effect.provideService(Client, client),
      Effect.forkChild,
    );

    yield* Deferred.await(started);
    yield* TestClock.adjust(2000);
    yield* Deferred.await(idle);
    expect(events).toEqual(["claim", "claim", "interrupted"]);
    yield* Fiber.interrupt(slot);
  });
});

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
    const failure = yield* client.Broken({ ...assignmentIds(), inputs: ["bad"] });
    yield* Deferred.succeed(release, undefined);
    const result = yield* Fiber.join(pending);
    expect(failure).toEqual({ defect: "Handler defect", usage: [] });
    expect(result).toEqual({ replies: [Result.succeed("ok")], usage: [] });
  }),
);

it.effect("HTTP preserves ordered members and reports item and batch failures per input", () =>
  Effect.gen(function* () {
    const batch = assignmentIds(2);
    batch.members[0].attempt = 3;
    const executions: Execution["Service"][] = [];
    const released: string[] = [];

    const lookup = Fn.make("Lookup", {
      input: Schema.String,
      output: Schema.Int,
      error: Schema.String,
      batch: { maxSize: 2, maxWait: "100 millis" },
      run: (inputs) =>
        Effect.gen(function* () {
          const execution = yield* Execution;
          executions.push(execution);

          yield* Effect.addFinalizer(() =>
            Effect.sync(() => void released.push(execution.physicalCallId)),
          );

          if (inputs[0] === "partial") {
            return [Result.succeed(1)];
          }

          if (inputs[0] === "offline") {
            return yield* Effect.fail("unavailable");
          }

          return inputs.map((input) =>
            input ? Result.succeed(input.length) : Result.fail("missing"),
          );
        }),
    });

    const pipeline = Pipeline.make("Lookups", { inboxes: [], functions: [lookup], outboxes: [] });
    const serve = yield* WorkerHttp.toWebHandler(pipeline);

    const client = yield* RpcClient.make(Worker.from(pipeline)[Rpcs]).pipe(
      Effect.provide(
        WorkerHttp.layerProtocol({ url: "https://worker.example/rpc" }).pipe(
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, (url, init) => serve(new Request(url, init))),
    );

    const mixed = yield* client.Lookup({ ...batch, inputs: ["", "abc"] });
    expect(mixed).toMatchObject({ replies: [Result.fail("missing"), Result.succeed(3)] });
    expect(executions).toEqual([batch]);
    expect(released).toEqual([batch.physicalCallId]);
    const offline = yield* client.Lookup({ ...assignmentIds(2), inputs: ["offline", "abc"] });

    expect(offline).toMatchObject({
      replies: [Result.fail("unavailable"), Result.fail("unavailable")],
    });

    const partial = yield* Effect.flip(
      client.Lookup({ ...assignmentIds(2), inputs: ["partial", "abc"] }),
    );

    expect(partial).toMatchObject({ _tag: "Rejected", reason: "WrongResultCount" });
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
    expect(pushed).toMatchObject({ replies: [Result.succeed([3]), Result.succeed([6])] });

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

              expect(exit).toEqual(
                Exit.succeed({ replies: [Result.succeed([5]), Result.succeed([1])], usage: [] }),
              );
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

    const attempt = assignmentIds().members[0];

    for (const members of [[attempt], [attempt, { ...attempt, attempt: 2 }]] as const) {
      const invalid = yield* Effect.flip(
        client.EmbedTrace({ ...assignmentIds(), members, inputs: ["a", "b"] }),
      );

      expect(invalid).toMatchObject({ _tag: "Rejected", reason: "InvalidBatch" });
    }

    expect(batches).toEqual([
      ["one", "longer"],
      ["hello", "x"],
    ]);

    const failed = yield* client.AnalyzeTrace({ ...assignmentIds(), inputs: ["trace"] });
    expect(failed).toMatchObject({ replies: [Result.fail({ _tag: "RateLimited" })] });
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

    expect(decoded).toMatchObject({ replies: [Result.succeed(trace)] });

    const sent = yield* client.Investigations({
      ...assignmentIds(),
      inputs: [
        {
          deliveryId: "d1",
          changes: [{ _tag: "Remove", row: { traceId: "t1", category: "timeout", severity: 3 } }],
        },
      ],
    });

    expect(sent).toMatchObject({ replies: [Result.succeed(undefined)] });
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
