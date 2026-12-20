import { LocalPipelineEngine } from "@tractorbeam/engine-local";
import * as LanguageModel from "effect/ai/LanguageModel";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { AwaitingEvidence, TourAudit, Tours, Turns } from "./TourAudit.ts";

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

  yield* audit
    .send(Turns, "conversation", [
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
    ])
    .pipe(Effect.flatMap((receipt) => receipt.await));

  yield* audit
    .send(Tours, "new", [{ id: "4pm", revision: 1, status: "booked" }])
    .pipe(Effect.flatMap((receipt) => receipt.await));

  const waiting = yield* audit.query(AwaitingEvidence);
  yield* Console.log("Waiting for booking records", waiting);

  yield* audit
    .send(Tours, "original", [{ id: "3pm", revision: 2, status: "booked" }])
    .pipe(Effect.flatMap((receipt) => receipt.await));

  yield* audit
    .send(Tours, "correction", [{ id: "3pm", revision: 3, status: "canceled" }])
    .pipe(Effect.flatMap((receipt) => receipt.await));

  yield* audit
    .send(Tours, "late", [{ id: "3pm", revision: 1, status: "booked" }])
    .pipe(Effect.flatMap((receipt) => receipt.await));
});

const Live = LocalPipelineEngine.layerMemory(TourAudit).pipe(Layer.provide(Offline));
await Effect.runPromise(demo.pipe(Effect.provide(Live)));
