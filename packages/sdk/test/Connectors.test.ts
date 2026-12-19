import { expect, it } from "@effect/vitest";
import { Connection, Fn, Query, Outbox, Inbox, Worker } from "@tractorbeam/sdk";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { DecodeTrace, Deliveries, Telemetry } from "../../../examples/Analytics.ts";

const assignment = <A>(input: A) =>
  ({
    physicalCallId: SecureRandom.uuidV4Unsafe(),
    logicalCallIds: [SecureRandom.uuidV4Unsafe()],
    attempt: 1,
    inputs: [input],
  }) as const;

it.effect("a malformed webhook fails its own call without stopping subsequent deliveries", () =>
  Effect.gen(function* () {
    const trace = { id: "42", status: "ok", messages: "hi", durationMs: 2 };
    const stream = yield* Deliveries;
    const client = yield* RpcTest.makeClient(Worker.make(DecodeTrace).rpcs);
    const seen: string[] = [];

    yield* Stream.runForEach(stream, (delivery) =>
      Effect.gen(function* () {
        seen.push(delivery.id);

        const call = client
          .DecodeTrace(assignment(delivery))
          .pipe(Effect.flatMap(Effect.fromResult));

        if (delivery.id === "bad") {
          const failure = yield* Effect.flip(call);
          expect(failure).toEqual({ _tag: "InvalidTrace", deliveryId: "bad" });
        } else {
          const result = yield* call;
          expect(result).toEqual([trace]);
        }
      }),
    );

    expect(seen).toEqual(["bad", "good"]);
  }).pipe(
    Effect.provide(Layer.merge(Deliveries.Live, DecodeTrace.Live)),
    Effect.provideService(Telemetry, {
      deliveries: Stream.make(
        { endpoint: "traces", event: "trace", id: "bad", offset: 1n, body: new Uint8Array() },
        {
          endpoint: "traces",
          event: "trace",
          id: "good",
          offset: 2n,
          body: new TextEncoder().encode(
            '{"id":"42","status":"ok","messages":"hi","durationMs":2}',
          ),
        },
      ),
    }),
  ),
);

it.effect("a triggered pull preserves change batches through an outbox layer", () =>
  Effect.gen(function* () {
    type Batch = Outbox.Batch<{ id: typeof Schema.String }>;

    class Database extends Context.Service<
      Database,
      { write: (batch: Batch) => Effect.Effect<void> }
    >()("@tractorbeam/sdk/test/Connectors.test/Database") {}
    const Warehouse = Connection.make("Warehouse", Database);

    const deltas: [Batch["changes"], Batch["changes"]] = [
      [{ _tag: "Insert", row: { id: "a" } }],
      [
        { _tag: "Remove", row: { id: "a" } },
        { _tag: "Insert", row: { id: "b" } },
      ],
    ];

    const Row = Schema.Struct({ id: Schema.String });
    const rows = Inbox.make("Rows", { schema: Row });

    const Read = Fn.make("Read", {
      input: Schema.Literals([0, 1]),
      output: Schema.Array(Query.Change(Row)),
      run: (i) => Effect.succeed(deltas[i]),
    });

    const query = Query.from(rows).select((r) => ({ id: r.id }));
    const mirror = Outbox.make("Mirror", { query: query.materialize() });
    const received: Batch[] = [];

    const worker = Worker.make(
      Read.Live,
      mirror.toLayer((batch) => Warehouse.use((client) => client.write(batch))),
    );

    yield* Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(worker.rpcs);

      for (const i of [0, 1] as const) {
        const [changes] = yield* client.Read(assignment(i)).pipe(Effect.flatMap(Effect.fromResult));

        yield* client
          .Mirror(assignment({ changes: changes!, deliveryId: String(i) }))
          .pipe(Effect.flatMap(Effect.fromResult));
      }
    }).pipe(
      Effect.provide(worker.layer),
      Effect.provideService(Warehouse, {
        write: (batch) =>
          Effect.sync(() => {
            received.push(batch);
          }),
      }),
    );

    expect(received).toEqual(
      deltas.map((changes, i) => ({
        changes,
        deliveryId: String(i),
        mode: { kind: "materialize" },
      })),
    );

    expect(query.stream().mode).toEqual({ kind: "stream" });
  }),
);
