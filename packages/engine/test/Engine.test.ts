import { expect, it } from "@effect/vitest";
import { Engine } from "@tractorbeam/engine";
import { and, eq, Execution, Query, Worker } from "@tractorbeam/sdk";
import * as Database from "@tractorbeam/sdk/internal/Database";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  analysisRows,
  AnalyzeTrace,
  Deliveries,
  Investigations,
  Model,
} from "../../../examples/Analytics.ts";

const row = { traceId: "42", category: "timeout", severity: 8 };

it.effect("a claim requires a positive witness in the transaction that reserves its slot", () =>
  Effect.gen(function* () {
    const Eligible = Database.table(
      "Eligible",
      Schema.Struct({ callId: Schema.String, slotId: Schema.String }),
    );

    const Claims = Database.table(
      "Claims",
      Schema.Struct({ callId: Schema.String, attemptId: Schema.String }),
    );

    const Reservations = Database.table(
      "Reservations",
      Schema.Struct({ slotId: Schema.String, attemptId: Schema.String }),
    );

    const claim = Effect.fn("claim")(function* (callId: string, slotId: string, attemptId: string) {
      const eligible = yield* Query.from(Eligible)
        .where((e) => and(eq(e.callId, callId), eq(e.slotId, slotId)))
        .exists();

      if (!eligible) {
        return yield* Effect.fail({ _tag: "Ineligible" as const });
      }

      yield* Claims.insert({ callId, attemptId });
      yield* Reservations.insert({ slotId, attemptId });
      return attemptId;
    }, Database.transaction);

    const writes: unknown[] = [];

    const run = (weight: bigint) =>
      claim("a", "gpu", "try1").pipe(
        Effect.provideService(Database.Database, {
          commit: (body) =>
            Effect.provideService(body, Database.Transaction, {
              rows: () => Effect.die("unexpected table scan"),
              replace: () => Effect.die("unexpected replacement"),
              query: () => Effect.succeed([[{}, weight]]),
              insert: (name, value) =>
                Effect.sync(() => {
                  writes.push([name, value]);
                }),
            }),
          snapshot: () => Effect.die("read outside transaction"),
          subscribe: () => Stream.empty,
        }),
      );

    const rejected = yield* Effect.flip(run(-1n));
    expect(rejected).toEqual({ _tag: "Ineligible" });
    expect(writes).toEqual([]);

    const accepted = yield* run(2n);
    expect(accepted).toBe("try1");

    expect(writes).toEqual([
      ["Claims", { callId: "a", attemptId: "try1" }],
      ["Reservations", { slotId: "gpu", attemptId: "try1" }],
    ]);
  }),
);

function adapter() {
  const appends: Parameters<Engine.Encoded["append"]>[] = [];

  const service = Engine.makeUnsafe({
    append: (...args) =>
      Effect.sync(() => {
        appends.push(args);
        return "commit-4";
      }),
    snapshot: () => Effect.succeed({ frontier: "4:1", rows: [[row, 2n]] }),
    subscribe: (_, after) => {
      if (after === "expired") {
        return Stream.fail({ _tag: "InvalidFrontier" as const });
      }

      return after === "4:1"
        ? Stream.make({ frontier: "4:2", rows: [[row, -2n]] as const })
        : Stream.make({ frontier: "invalid", rows: [[{ traceId: 42 }, 1n]] as const });
    },
  });

  return { service, appends };
}

it.effect("an inbox append passes the scoped input identity and raw bytes to the backend", () => {
  const { service, appends } = adapter();

  const delivery = {
    id: "e1",
    endpoint: "traces",
    event: "trace",
    offset: 3n,
    body: new Uint8Array([0, 255]),
  };

  return Effect.gen(function* () {
    const engine = yield* Engine.Engine;
    const commit = yield* engine.append(Deliveries, "traces/e1", [[delivery, 1n]]);
    expect(commit).toBe("commit-4");
    expect(appends).toEqual([["Deliveries", "traces/e1", [[delivery, 1n]]]]);
  }).pipe(Effect.provideService(Engine.Engine, service));
});

it.effect("a snapshot resumes at its refresh frontier and rejects malformed deltas", () =>
  Effect.gen(function* () {
    const { service } = adapter();
    const snapshot = yield* service.snapshot(analysisRows);
    expect(snapshot.rows).toEqual([[row, 2n]]);
    const changes = yield* Stream.runCollect(service.subscribe(analysisRows, snapshot.frontier));
    expect(changes).toEqual([{ frontier: "4:2", rows: [[row, -2n]] }]);
    const error = yield* service.subscribe(analysisRows, "bad").pipe(Stream.runDrain, Effect.flip);
    expect(error._tag).toBe("SchemaError");

    const expired = yield* service
      .subscribe(analysisRows, "expired")
      .pipe(Stream.runDrain, Effect.flip);

    expect(expired._tag).toBe("InvalidFrontier");
  }),
);

const logicalCallId = SecureRandom.uuidV4Unsafe();
const firstId = SecureRandom.uuidV4Unsafe();
const secondId = SecureRandom.uuidV4Unsafe();

it.effect("a worker runs attempts with fresh execution context without an engine or database", () =>
  Effect.gen(function* () {
    const client = yield* RpcTest.makeClient(Worker.make(AnalyzeTrace).rpcs);

    const first = yield* client.AnalyzeTrace({
      inputs: ["input"],
      logicalCallIds: [logicalCallId],
      physicalCallId: firstId,
      attempt: 1,
    });

    const second = yield* client.AnalyzeTrace({
      inputs: ["input"],
      logicalCallIds: [logicalCallId],
      physicalCallId: secondId,
      attempt: 2,
    });

    expect(first).toEqual(Result.fail({ _tag: "RateLimited" }));

    expect(second).toEqual(
      Result.succeed([{ category: `${logicalCallId}/${secondId}/2/input`, severity: 1 }]),
    );

    const malformed = yield* Effect.flip(
      Schema.decodeUnknownEffect(AnalyzeTrace.rpc.payloadSchema)({
        inputs: [42],
        logicalCallIds: [logicalCallId],
        physicalCallId: firstId,
        attempt: 1,
      }),
    );

    expect(malformed._tag).toBe("SchemaError");
  }).pipe(
    Effect.provide(
      Worker.make(AnalyzeTrace).layer.pipe(
        Layer.provide(
          AnalyzeTrace.layer((text) =>
            Effect.gen(function* () {
              const model = yield* Model;
              const execution = yield* Execution;
              return yield* model.classify(
                `${execution.logicalCallIds[0]}/${execution.physicalCallId}/${execution.attempt}/${text}`,
              );
            }),
          ),
        ),
      ),
    ),
    Effect.provideService(Model, {
      classify: (text) =>
        text === `${logicalCallId}/${firstId}/1/input`
          ? Effect.fail({ _tag: "RateLimited" as const })
          : Effect.succeed({ category: text, severity: 1 }),
    }),
  ),
);

it.effect("outbox dispatch preserves signed changes and the delivery identity", () =>
  Effect.gen(function* () {
    const received: unknown[] = [];
    const batch = { deliveryId: "d1", changes: [[row, -2n]] } as const;
    const worker = Worker.make(Investigations);

    yield* Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(worker.rpcs);

      yield* client.Investigations({
        inputs: [batch],
        physicalCallId: SecureRandom.uuidV4Unsafe(),
        logicalCallIds: [SecureRandom.uuidV4Unsafe()],
        attempt: 2,
      });
    }).pipe(
      Effect.provide(
        worker.layer.pipe(
          Layer.provide(
            Investigations.layer((delivery) =>
              Effect.sync(() => {
                received.push(delivery);
              }),
            ),
          ),
        ),
      ),
    );

    expect(received).toEqual([{ ...batch, mode: Investigations.query.mode }]);
  }),
);
