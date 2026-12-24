import { expect, it } from "@effect/vitest";
import {
  Connection,
  eq,
  Inbox,
  LocalPipelineEngine,
  Pipeline,
  Query,
} from "@tractorbeam/pipelines";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import {
  DecodeTrace,
  Deliveries,
  Telemetry,
  Traces,
} from "../../../examples/analytics/src/Analytics.ts";
import { Sql } from "./sqlite.ts";

it.effect("two accounts on the same provider receive only their own webhooks", () => {
  const east = Connection.make("East", Inbox.Webhooks);
  const west = Connection.make("West", Inbox.Webhooks);
  const first = Inbox.webhook("First", east);
  const second = Inbox.webhook("Second", west);
  const event = { endpoint: "issues", offset: 1n, event: "edit", body: new Uint8Array() };
  const a = { ...event, id: "a" };
  const b = { ...event, id: "b" };

  return Effect.gen(function* () {
    const left = yield* Effect.flatMap(first, Stream.runCollect);
    const right = yield* Effect.flatMap(second, Stream.runCollect);
    expect(left).toEqual([a]);
    expect(right).toEqual([b]);
  }).pipe(
    Effect.provide([first.Live, second.Live]),
    Effect.provideService(east, { deliveries: Stream.make(a) }),
    Effect.provideService(west, { deliveries: Stream.make(b) }),
  );
});

const Ingest = Pipeline.make("Ingest", {
  inboxes: [Deliveries],
  functions: [DecodeTrace],
  views: [Traces],
  outboxes: [],
});

it.effect("a malformed webhook fails its own call without stopping subsequent deliveries", () =>
  Effect.gen(function* () {
    const service = yield* Ingest;
    const stream = yield* Deliveries;
    yield* Stream.runForEach(stream, (delivery) => service.evaluate(Deliveries.insert([delivery])));

    const failures = yield* service.evaluate(
      Query.from(DecodeTrace.logicalCalls)
        .where((call) => eq(call.status._tag, "Failed"))
        .select((call) => call.status.error),
    );

    const { rows } = yield* service.snapshot(Traces);
    expect(failures).toEqual([{ _tag: "InvalidTrace", deliveryId: "bad" }]);
    expect(rows).toEqual([{ id: "42", status: "ok", messages: "hi", durationMs: 2 }]);
  }).pipe(
    Effect.provide([
      Deliveries.Live,
      LocalPipelineEngine.layerSql(Ingest).pipe(Layer.provide(Sql)),
    ]),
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
