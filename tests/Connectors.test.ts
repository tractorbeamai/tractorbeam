import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Connection, Fn, Query, Outbox, Inbox } from "tractorbeam-effect-draft";
import { Scheduler } from "tractorbeam-effect-draft/scheduling";

import { DecodeTrace, Deliveries, Telemetry } from "../examples/Analytics.ts";
import { Handlers, Triage, Work } from "../examples/Triage.ts";

it.effect("GitHub edits produce distinct refresh inputs and only the function reads GitHub", () => {
  const reads: string[] = [];

  const delivery = (id: string, offset: bigint, action: string) => ({
    id,
    offset,
    endpoint: "work",
    event: "issues",
    body: new TextEncoder().encode(`{"action":"${action}","issue":{"node_id":"I_7"}}`),
  });

  return Effect.gen(function* () {
    const events = yield* Triage.inboxes[0];
    const decode = yield* Triage.functions[0];
    const fetch = yield* Triage.functions[1];
    const batches = yield* Stream.runCollect(events);
    const deliveries = batches.flatMap((batch) => batch.map(([row]) => row));
    expect(deliveries.map((d) => d.id)).toEqual(["ignore", "first", "edit", "delete"]);

    const rows = yield* Scheduler.execute(
      decode,
      deliveries.filter((d) => d.event === "issues"),
    );

    expect(reads).toEqual([]);

    expect(rows.map((row) => [row.refresh.deliveryId, row.deleted])).toEqual([
      ["first", false],
      ["edit", false],
      ["delete", true],
    ]);

    const issues = yield* Scheduler.execute(fetch, [rows[1]!.refresh]);
    expect(reads).toEqual(["I_7"]);
    expect(issues).toEqual([{ title: "Edited", state: "open" }]);
  }).pipe(
    Effect.provide(Handlers),
    Effect.provideService(Work, {
      deliveries: Stream.make(
        { ...delivery("ignore", 0n, ""), event: "ping", body: new Uint8Array() },
        delivery("first", 1n, "opened"),
        delivery("edit", 2n, "edited"),
        delivery("delete", 3n, "deleted"),
      ),
      getIssue: (nodeId) =>
        Effect.sync(() => {
          reads.push(nodeId);
          return { title: "Edited", state: "open" as const };
        }),
    }),
  );
});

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
      >()("tractorbeam-effect-draft/tests/Connectors.test/Database") {}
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
