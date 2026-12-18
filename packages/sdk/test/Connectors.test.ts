import { expect, it } from "@effect/vitest";
import { Connection, Fn, Query, Outbox, Inbox } from "@tractorbeam/sdk";
import { Scheduler } from "@tractorbeam/sdk/scheduling";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { DecodeTrace, Deliveries, Telemetry } from "../../../examples/Analytics.ts";

it.effect("a malformed webhook fails its own call without stopping subsequent deliveries", () =>
  Effect.gen(function* () {
    const trace = { id: "42", status: "ok", messages: "hi", durationMs: 2 };
    const stream = yield* Deliveries;
    const decode = yield* DecodeTrace;
    const seen: string[] = [];

    yield* Stream.runForEach(stream, (batch) =>
      Effect.gen(function* () {
        const [delivery, weight] = batch[0]!;
        expect(weight).toBe(1n);
        seen.push(delivery.id);
        const call = Scheduler.execute(decode, [delivery]);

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

it.effect(
  "a triggered pull preserves transaction boundaries and signed weights through an outbox layer",
  () =>
    Effect.gen(function* () {
      type Batch = Outbox.Batch<{ id: typeof Schema.String }>;

      class Database extends Context.Service<
        Database,
        { write: (batch: Batch) => Effect.Effect<void> }
      >()("@tractorbeam/sdk/test/Connectors.test/Database") {}
      const Warehouse = Connection.make("Warehouse", Database);

      const deltas: [Batch["changes"], Batch["changes"]] = [
        [[{ id: "a" }, 2n]],
        [
          [{ id: "a" }, -2n],
          [{ id: "b" }, 1n],
        ],
      ];

      const Row = Schema.Struct({ id: Schema.String });
      const rows = Inbox.make("Rows", { schema: Row });

      const Read = Fn.make("Read", {
        input: Schema.Literals([0, 1]),
        output: Schema.Array(Schema.Tuple([Row, Schema.BigInt])),
        run: (i) => Effect.succeed(deltas[i]),
      });

      const query = Query.from(rows).select((r) => ({ id: r.id }));
      const mirror = Outbox.make("Mirror", { query: query.materialize() });
      const received: Batch[] = [];

      const Live = Layer.merge(
        Read.Live,
        mirror.layer((batch) => Warehouse.use((client) => client.write(batch))),
      );

      yield* Effect.gen(function* () {
        const write = yield* mirror;

        const read = yield* Read;
        const pages = yield* Scheduler.execute(read, [0, 1]);

        yield* Effect.forEach(pages, (changes, i) => write({ changes, deliveryId: String(i) }), {
          concurrency: 1,
        });
      }).pipe(
        Effect.provide(Live),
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
