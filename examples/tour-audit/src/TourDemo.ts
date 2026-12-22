import { SqliteClient } from "@effect/sql-sqlite-node";
import { LocalPipelineEngine, Query } from "@tractorbeam/sdk";
import * as LanguageModel from "effect/ai/LanguageModel";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { AwaitingEvidence, DoubleBookings, TourAudit, Tours, Turns } from "./TourAudit";

// A fixed response for this synthetic conversation. Replace this layer
// with a provider's LanguageModel layer to evaluate your own turns.
const Offline = Layer.effect(
  LanguageModel.LanguageModel,
  LanguageModel.make({
    generateText: () =>
      Console.log("Reading the assistant's promise").pipe(
        Effect.as([{ type: "text" as const, text: '{"promise":"moved"}' }]),
      ),
    streamText: () => Stream.empty,
  }),
);

const demo = Effect.gen(function* () {
  const audit = yield* TourAudit;

  yield* audit.evaluate(
    Turns.insert([
      {
        traceId: "tour-17",
        turn: 6,
        originalId: "3pm",
        replacementId: "4pm",
        conversation: {
          request: "Can we move my 3 pm tour to 4?",
          toolResult: "Appointment scheduled for 4 pm.",
          reply: "I've moved your tour to 4 pm.",
        },
      },
    ]),
    { id: "conversation" },
  );

  yield* audit.evaluate(Tours.insert([{ id: "4pm", revision: 1, status: "booked" }]), {
    id: "new",
  });

  const waiting = yield* audit.evaluate(AwaitingEvidence);
  yield* Console.log("Waiting for booking records", waiting);

  yield* audit.evaluate(Tours.insert([{ id: "3pm", revision: 2, status: "booked" }]), {
    id: "original",
  });

  yield* audit.evaluate(Tours.insert([{ id: "3pm", revision: 3, status: "canceled" }]), {
    id: "correction",
  });

  yield* audit.evaluate(Tours.insert([{ id: "3pm", revision: 1, status: "booked" }]), {
    id: "late",
  });

  // An insert finishes once its changes are in the outbox. Let the writes finish before exiting.
  yield* audit
    .evaluate(Query.from(DoubleBookings.deliveries).select((d) => ({ tag: d.status._tag })))
    .pipe(
      Effect.repeat({
        schedule: Schedule.spaced("10 millis"),
        until: (rows) => rows.every(({ tag }) => tag === "Succeeded"),
      }),
    );
});

const Live = LocalPipelineEngine.layerSql(TourAudit).pipe(
  Layer.provide([Offline, SqliteClient.layer({ filename: ":memory:" })]),
);

await Effect.runPromise(demo.pipe(Effect.provide(Live)));
