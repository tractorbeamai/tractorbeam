import { expect, it } from "@effect/vitest";
import {
  LocalPipelineEngine,
  and,
  Pipeline,
  eq,
  Execution,
  Query,
  View,
  Worker,
} from "@tractorbeam/sdk";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  AnalyzeTrace,
  Deliveries,
  Investigations,
  Model,
} from "../../../examples/analytics/Analytics.ts";
import { ProcedureRpc } from "../src/internal/procedure.ts";
import * as Storage from "../src/internal/storage.ts";
import { Handlers, Rpcs } from "../src/internal/worker.ts";

const row = { traceId: "42", category: "timeout", severity: 8 };

it.effect("a claim requires a positive witness in the transaction that reserves its slot", () =>
  Effect.gen(function* () {
    const Eligible = Storage.table(
      "Eligible",
      Schema.Struct({ callId: Schema.String, slotId: Schema.String }),
    );

    const Claims = Storage.table(
      "Claims",
      Schema.Struct({ callId: Schema.String, attemptId: Schema.String }),
    );

    const Reservations = Storage.table(
      "Reservations",
      Schema.Struct({ slotId: Schema.String, attemptId: Schema.String }),
    );

    const claim = Effect.fn("claim")(function* (callId: string, slotId: string, attemptId: string) {
      const tx = yield* Storage.Transaction;

      const eligible = yield* tx.first(
        Query.from(Eligible)
          .where((e) => and(eq(e.callId, callId), eq(e.slotId, slotId)))
          .select((e) => ({ callId: e.callId })),
        [Eligible],
      );

      if (Option.isNone(eligible)) {
        return yield* Effect.fail({ _tag: "Ineligible" as const });
      }

      yield* Claims.insert({ callId, attemptId });
      yield* Reservations.insert({ slotId, attemptId });
      return attemptId;
    }, Storage.transaction);

    const db = yield* Storage.Storage;
    yield* db.commit(Eligible.insert({ callId: "a", slotId: "cpu" }));
    yield* db.commit(Eligible.insert({ callId: "b", slotId: "gpu" }));
    const rejected = yield* Effect.flip(claim("a", "gpu", "try1"));
    expect(rejected).toEqual({ _tag: "Ineligible" });
    const beforeClaims = yield* db.snapshot(Claims);
    const beforeReservations = yield* db.snapshot(Reservations);
    expect(beforeClaims.rows).toEqual([]);
    expect(beforeReservations.rows).toEqual([]);
    yield* db.commit(Eligible.insert({ callId: "a", slotId: "gpu" }));
    const accepted = yield* claim("a", "gpu", "try1");
    expect(accepted).toBe("try1");
    const claims = yield* db.snapshot(Claims);
    const reservations = yield* db.snapshot(Reservations);
    expect(claims.rows).toEqual([{ callId: "a", attemptId: "try1" }]);
    expect(reservations.rows).toEqual([{ slotId: "gpu", attemptId: "try1" }]);
  }).pipe(Effect.provide(Storage.layerMemory)),
);

it.effect(
  "the engine preserves raw deliveries and validates every read against the requested schema",
  () => {
    const query = Query.from(Deliveries).select((d) => ({ body: d.body, offset: d.offset }));

    const Bytes = View.make("Bytes", { query });

    const pipeline = Pipeline.make("Raw", {
      inboxes: [Deliveries],
      functions: [],
      outboxes: [],
      views: [Bytes],
    });

    const delivery = {
      id: "e1",
      endpoint: "traces",
      event: "trace",
      offset: 3n,
      body: new Uint8Array([0, 255]),
    };

    return Effect.gen(function* () {
      const service = yield* pipeline;
      const before = yield* service.snapshot(Bytes);

      yield* service
        .send(Deliveries, "traces/e1", [delivery])
        .pipe(Effect.flatMap((receipt) => receipt.await));

      const snapshot = yield* service.snapshot(Bytes);
      expect(snapshot.rows).toEqual([{ body: delivery.body, offset: 3n }]);

      const incompatible = {
        ...query,
        schema: Schema.Struct({ body: Schema.String, offset: Schema.BigInt }),
      };

      const malformed = yield* Effect.flip(service.query(incompatible));
      expect(malformed._tag).toBe("SchemaError");
      const WrongSchema = View.make("Bytes", { query: incompatible });
      const mismatch = yield* Effect.flip(service.snapshot(WrongSchema));
      expect(mismatch._tag).toBe("SchemaError");

      const error = yield* service
        .subscribe(WrongSchema, before.frontier)
        .pipe(Stream.take(1), Stream.runDrain, Effect.flip);

      expect(error._tag).toBe("SchemaError");

      const expired = yield* service.subscribe(Bytes, "expired").pipe(Stream.runDrain, Effect.flip);

      expect(expired._tag).toBe("InvalidFrontier");
    }).pipe(Effect.provide(LocalPipelineEngine.layerMemory(pipeline)));
  },
);

const logicalCallId = SecureRandom.uuidV4Unsafe();
const firstId = SecureRandom.uuidV4Unsafe();
const secondId = SecureRandom.uuidV4Unsafe();

it.effect("a worker runs attempts with fresh execution context without an engine or database", () =>
  Effect.gen(function* () {
    const client = yield* RpcTest.makeClient(Worker.make(AnalyzeTrace)[Rpcs]);

    const first = yield* client.AnalyzeTrace({
      inputs: ["input"],
      physicalCallId: firstId,
      attempts: [{ logicalCallId, attempt: 1 }],
    });

    const second = yield* client.AnalyzeTrace({
      inputs: ["input"],
      physicalCallId: secondId,
      attempts: [{ logicalCallId, attempt: 2 }],
    });

    expect(first).toEqual([Result.fail({ _tag: "RateLimited" })]);

    expect(second).toEqual([
      Result.succeed({ category: `${logicalCallId}/${secondId}/2/input`, severity: 1 }),
    ]);

    const malformed = yield* Effect.flip(
      Schema.decodeUnknownEffect(AnalyzeTrace[ProcedureRpc].payloadSchema)({
        inputs: [42],
        physicalCallId: firstId,
        attempts: [{ logicalCallId, attempt: 1 }],
      }),
    );

    expect(malformed._tag).toBe("SchemaError");
  }).pipe(
    Effect.provide(
      Worker.make(
        AnalyzeTrace.toLayer((text) =>
          Effect.gen(function* () {
            const model = yield* Model;
            const execution = yield* Execution;
            const item = execution.attempts[0];
            return yield* model.classify(
              `${item.logicalCallId}/${execution.physicalCallId}/${item.attempt}/${text}`,
            );
          }),
        ),
      )[Handlers],
    ),
    Effect.provideService(Model, {
      classify: (text) =>
        text === `${logicalCallId}/${firstId}/1/input`
          ? Effect.fail({ _tag: "RateLimited" as const })
          : Effect.succeed({ category: text, severity: 1 }),
    }),
  ),
);

it.effect("outbox dispatch preserves removals and the delivery identity", () =>
  Effect.gen(function* () {
    const received: unknown[] = [];
    const batch = { deliveryId: "d1", changes: [{ _tag: "Remove", row }] } as const;

    const worker = Worker.make(
      Investigations.toLayer((delivery) =>
        Effect.sync(() => {
          received.push(delivery);
        }),
      ),
    );

    yield* Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(worker[Rpcs]);

      yield* client.Investigations({
        inputs: [batch],
        physicalCallId: SecureRandom.uuidV4Unsafe(),
        attempts: [{ logicalCallId: SecureRandom.uuidV4Unsafe(), attempt: 2 }],
      });
    }).pipe(Effect.provide(worker[Handlers]));

    expect(received).toEqual([batch]);
  }),
);
