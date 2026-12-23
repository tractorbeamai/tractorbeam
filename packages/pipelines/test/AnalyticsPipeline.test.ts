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
} from "@tractorbeam/pipelines";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  AnalyzeTrace,
  Deliveries,
  Investigations,
  Model,
} from "../../../examples/analytics/src/Analytics.ts";
import * as Database from "../src/internal/database/database.ts";
import { Handlers, RpcId, Rpcs } from "../src/internal/worker/worker.ts";
import { Storage, Sql } from "./sqlite.ts";

const transaction = <A, E>(body: Effect.Effect<A, E, Database.Transaction>) =>
  Effect.flatMap(Database.Database, (db) => db.transaction(body));

const row = { traceId: "42", category: "timeout", severity: 8 };

it.effect("a claim requires a positive witness in the transaction that reserves its slot", () =>
  Effect.gen(function* () {
    const Eligible = Database.table(
      "Eligible",
      Schema.Struct({ callId: Schema.String, slotId: Schema.String }),
      { key: ({ callId, slotId }) => `${callId}/${slotId}` },
    );

    const Claims = Database.table(
      "Claims",
      Schema.Struct({ callId: Schema.String, attemptId: Schema.String }),
      { key: (claim) => claim.callId },
    );

    const Reservations = Database.table(
      "Reservations",
      Schema.Struct({ slotId: Schema.String, attemptId: Schema.String }),
      { key: (reservation) => reservation.slotId },
    );

    const claim = Effect.fn("claim")(function* (callId: string, slotId: string, attemptId: string) {
      const tx = yield* Database.Transaction;

      const [eligible] = yield* tx.query(
        Query.from(Eligible)
          .where((e) => and(eq(e.callId, callId), eq(e.slotId, slotId)))
          .select((e) => ({ callId: e.callId })),
      );

      if (!eligible) {
        return yield* Effect.fail({ _tag: "Ineligible" as const });
      }

      yield* tx.put(Claims, { callId, attemptId });
      yield* tx.put(Reservations, { slotId, attemptId });
      return attemptId;
    }, transaction);

    const db = yield* Database.Database;
    yield* db.define(Eligible, Claims, Reservations);

    const allow = (callId: string, slotId: string) =>
      Effect.flatMap(Database.Transaction, (tx) => tx.put(Eligible, { callId, slotId })).pipe(
        transaction,
      );

    const recorded = Effect.all(
      {
        claims: db.query(Query.from(Claims).select((claim) => claim)),
        reservations: db.query(Query.from(Reservations).select((reservation) => reservation)),
      },
      { concurrency: 1 },
    );

    yield* allow("a", "cpu");
    yield* allow("b", "gpu");
    const rejected = yield* Effect.flip(claim("a", "gpu", "try1"));
    expect(rejected).toEqual({ _tag: "Ineligible" });
    const before = yield* recorded;
    expect(before).toEqual({ claims: [], reservations: [] });
    yield* allow("a", "gpu");
    const accepted = yield* claim("a", "gpu", "try1");
    expect(accepted).toBe("try1");
    const after = yield* recorded;

    expect(after).toEqual({
      claims: [{ callId: "a", attemptId: "try1" }],
      reservations: [{ slotId: "gpu", attemptId: "try1" }],
    });
  }).pipe(Effect.provide(Storage)),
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

      yield* service.evaluate(Deliveries.insert([delivery]));

      yield* service.evaluate(
        Deliveries.insert([
          { ...delivery, offset: 4n, body: new Uint8Array([1]) },
          { ...delivery, offset: 5n, endpoint: "logs" },
          { ...delivery, offset: 6n, id: "e2" },
        ]),
      );

      const snapshot = yield* service.snapshot(Bytes);

      expect(snapshot.rows).toEqual(
        [3n, 5n, 6n].map((offset) => ({ body: delivery.body, offset })),
      );

      const incompatible = {
        ...query,
        schema: Schema.Struct({ body: Schema.String, offset: Schema.BigInt }),
      };

      const malformed = yield* Effect.flip(
        service.evaluate({ ...query, schema: Schema.Struct({ body: Schema.Finite }) }),
      );

      expect(malformed._tag).toBe("SchemaError");
      const WrongSchema = View.make("Bytes", { query: incompatible });
      const mismatch = yield* Effect.flip(service.snapshot(WrongSchema));
      expect(mismatch._tag).toBe("SchemaError");

      const error = yield* service
        .subscribe(WrongSchema, before.cursor)
        .pipe(Stream.take(1), Stream.runDrain, Effect.flip);

      expect(error._tag).toBe("SchemaError");

      const expired = yield* service.subscribe(Bytes, "expired").pipe(Stream.runDrain, Effect.flip);

      expect(expired._tag).toBe("InvalidCursor");
    }).pipe(Effect.provide(LocalPipelineEngine.layerSql(pipeline).pipe(Layer.provide(Sql))));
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
      Schema.decodeUnknownEffect(AnalyzeTrace[RpcId].payloadSchema)({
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
