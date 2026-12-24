import { expect, it } from "@effect/vitest";
import { eq, LocalPipelineEngine, Pipeline, Query } from "@tractorbeam/pipelines";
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
