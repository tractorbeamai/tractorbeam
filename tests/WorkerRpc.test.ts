import { expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpEffect from "effect/http/HttpEffect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";
import { Worker } from "tractorbeam-effect-draft";

import {
  AnalyzeTrace,
  AnalyticsWorker,
  DecodeTrace,
  EmbedTrace,
  Investigations,
  Model,
} from "../examples/Analytics.ts";

const assignmentIds = (size = 1) => ({
  physicalCallId: SecureRandom.uuidV4Unsafe(),
  logicalCallIds: [
    SecureRandom.uuidV4Unsafe(),
    ...Array.from({ length: size - 1 }, () => SecureRandom.uuidV4Unsafe()),
  ] as const,
  attempt: 1,
});

it("a worker exposes only its chosen procedures and rejects duplicate names", () => {
  expect([...Worker.make(EmbedTrace).rpcs.requests.keys()]).toEqual(["EmbedTrace"]);

  expect([...AnalyticsWorker.rpcs.requests.keys()]).toEqual([
    "DecodeTrace",
    "AnalyzeTrace",
    "EmbedTrace",
    "Investigations",
  ]);

  expect(() => Worker.make(AnalyzeTrace, AnalyzeTrace)).toThrow("unique");
});

it.effect("HTTP push and a decoded pull assignment invoke the same physical batch", () => {
  const batches: (readonly string[])[] = [];

  const Handlers = Layer.mergeAll(
    DecodeTrace.Live,
    Investigations.layer(({ changes }) =>
      Effect.sync(() => {
        expect(changes[0]?.[1]).toBe(-2n);
      }),
    ),
    AnalyzeTrace.Live.pipe(
      Layer.provide(
        Layer.succeed(Model, {
          classify: () => Effect.fail({ _tag: "RateLimited" as const }),
        }),
      ),
    ),
    EmbedTrace.layer({
      batch: { maxSize: 2, maxWait: "100 millis", key: (text) => text.startsWith("!") },
      run: (texts) =>
        Effect.sync(() => {
          batches.push(texts);
          return texts.map((text) => [text.length]);
        }),
    }),
  );

  return Effect.gen(function* () {
    const http = yield* RpcServer.toHttpEffect(AnalyticsWorker.rpcs).pipe(
      Effect.provide(Layer.merge(AnalyticsWorker.layer, RpcSerialization.layerJson)),
    );

    const serve = HttpEffect.toWebHandler(http);

    const Transport = RpcClient.layerProtocolHttp({ url: "https://worker.example/rpc" }).pipe(
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(FetchHttpClient.layer),
    );

    const client = yield* RpcClient.make(AnalyticsWorker.rpcs).pipe(
      Effect.provide(Transport),
      Effect.provideService(FetchHttpClient.Fetch, (url, init) => serve(new Request(url, init))),
    );

    const batch = assignmentIds(2);
    const pushed = yield* client.EmbedTrace({ ...batch, inputs: ["one", "longer"] });
    expect(pushed).toEqual(Result.succeed([[3], [6]]));

    const assignment = yield* Schema.decodeEffect(Schema.toCodecJson(EmbedTrace.rpc.payloadSchema))(
      {
        ...assignmentIds(2),
        attempt: 2,
        inputs: ["hello", "x"],
      },
    );

    const pulled = yield* EmbedTrace.execute(assignment);
    expect(pulled).toEqual(Result.succeed([[5], [1]]));

    const rejected = yield* Effect.flip(
      client.EmbedTrace({
        ...assignmentIds(3),
        inputs: ["a", "b", "c"],
      }),
    );

    expect(rejected).toMatchObject({ _tag: "Rejected", reason: "InvalidBatch" });

    const mixed = yield* Effect.flip(
      client.EmbedTrace({ ...assignmentIds(2), inputs: ["a", "!b"] }),
    );

    expect(mixed).toMatchObject({ _tag: "Rejected", reason: "InvalidBatch" });

    const id = SecureRandom.uuidV4Unsafe();

    for (const logicalCallIds of [[id], [id, id]] as const) {
      const invalid = yield* Effect.flip(
        client.EmbedTrace({ ...assignmentIds(), logicalCallIds, inputs: ["a", "b"] }),
      );

      expect(invalid).toMatchObject({ _tag: "Rejected", reason: "InvalidBatch" });
    }

    expect(batches).toEqual([
      ["one", "longer"],
      ["hello", "x"],
    ]);

    const failed = yield* client.AnalyzeTrace({ ...assignmentIds(), inputs: ["trace"] });
    expect(failed).toEqual(Result.fail({ _tag: "RateLimited" }));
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

    expect(decoded).toEqual(Result.succeed([trace]));

    const sent = yield* client.Investigations({
      ...assignmentIds(),
      inputs: [
        { deliveryId: "d1", changes: [[{ traceId: "t1", category: "timeout", severity: 3 }, -2n]] },
      ],
    });

    expect(sent).toEqual(Result.succeed([undefined]));
  }).pipe(Effect.provide(Handlers));
});

it.effect("a partial response cannot silently shift the logical result mapping", () =>
  Effect.gen(function* () {
    const failure = yield* Effect.flip(
      EmbedTrace.execute({ ...assignmentIds(2), inputs: ["a", "bc"] }),
    );

    expect(failure).toMatchObject({ _tag: "Rejected", reason: "WrongResultCount" });
  }).pipe(
    Effect.provide(
      EmbedTrace.layer({
        batch: { maxSize: 2, maxWait: "100 millis" },
        run: () => Effect.succeed([[2]]),
      }),
    ),
  ),
);
