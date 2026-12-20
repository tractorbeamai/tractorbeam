# Keep a review queue correct as bookings change

The assistant says it moved a tour to 4 pm. Both appointments are still booked, so a reviewer gets a warning. Someone cancels the original tour. Then an older event arrives saying it's booked. Should the warning come back?

Run the [offline tour audit](../examples/tour-audit/TourDemo.ts) from the repository root after `pnpm install`. It uses a fixed model response and needs no API key.

```sh
node examples/tour-audit/TourDemo.ts
```

The [audit](../examples/tour-audit/TourAudit.ts) reads the assistant's promise once. Four booking records arrive, one at a time. Watch what happens to turn 6 of `tour-17`:

| Booking record             | Review queue                                   |
| -------------------------- | ---------------------------------------------- |
| `4pm` revision 1: booked   | Still waiting for the `3pm` record.            |
| `3pm` revision 2: booked   | `Insert` the reply. Both tours are booked.     |
| `3pm` revision 3: canceled | `Remove` the same reply. Only `4pm` is booked. |
| `3pm` revision 1: booked   | No change. Revision 3 still wins.              |

That `Remove` is a **retraction**. The reply still exists, but it no longer belongs in the review queue. No one deleted a row from either inbox.

The scenario comes from a [course trace and reviewer note](https://github.com/ai-evals-course/recipe-chatbot/blob/e08dec083c32e4e300dd87d9439661cf815039c4/lesson-4/nurtureboss_traces_labeled.json#L983-L1280). The conversation alone can't establish the state of the original appointment. The demo adds a fictional booking feed to detect current duplicates. It can't tell you who caused them.

## Choose the current booking

Use the revision from the booking system to decide which record wins. The order in which your application receives messages can change when a sender retries a delivery.

Put the TypeScript snippets below in `examples/tour-audit/Changes.ts` in order. They reuse the demo's `Tours` inbox.

```ts
import { LocalPipelineEngine } from "@tractorbeam/engine-local";
import { Pipeline, Query, View, eq } from "@tractorbeam/sdk";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { Tours } from "./TourAudit.ts";

const latest = Query.from(Tours)
  .latestBy(
    (t) => t.id,
    (t) => t.revision,
  )
  .select((t) => t);
```

[`latestBy`](reference/query.md#latestby) picks the largest revision for each ID, regardless of arrival order. Each revision must be unique within its ID.

## Filter after choosing the winner

Keep only tours whose **latest** status is `booked`. Filtering first would hide the cancellation and leave revision 2 in the result.

```ts
const booked = Query.from(latest)
  .where((t) => eq(t.status, "booked"))
  .select((t) => ({ status: t.status }));
```

The audit keeps IDs to check both bookings. For a count, keep only `status`. Two different bookings can now produce identical rows. Dropping one would undercount appointments.

## Read a snapshot

Register the query as a [view](reference/view.md) so you can load the count when a dashboard opens and follow changes afterward.

```ts
const Booked = View.make("Booked", { query: booked });
const Schedule = Pipeline.make("Schedule", {
  inboxes: [Tours],
  views: [Booked],
  functions: [],
  outboxes: [],
});
```

Send both bookings together and wait for the view to catch up. A snapshot gives you the rows and a `frontier`, a bookmark for that version of the view.

```ts
const load = Effect.gen(function* () {
  const schedule = yield* Schedule;
  const receipt = yield* schedule.send(Tours, "both", [
    { id: "4pm", revision: 1, status: "booked" },
    { id: "3pm", revision: 2, status: "booked" },
  ]);
  yield* receipt.await;
  return yield* schedule.snapshot(Booked);
});
```

`rows` contains `[{ status: "booked" }, { status: "booked" }]`. The number of copies of a row is its **multiplicity**. Here it's two. A set would lose one booking.

## Follow changes from the snapshot

Cancel the original tour, then subscribe from the saved frontier. Even though the cancellation happened before we opened the stream, the first frame includes its effect.

```ts
const demo = Effect.gen(function* () {
  const schedule = yield* Schedule;
  const start = yield* load;
  const receipt = yield* schedule.send(Tours, "correction", [
    { id: "3pm", revision: 3, status: "canceled" },
  ]);
  yield* receipt.await;

  let bookings = start.rows.length;
  yield* schedule.subscribe(Booked, start.frontier).pipe(
    Stream.take(1),
    Stream.runForEach((frame) =>
      Effect.sync(() => {
        for (const change of frame.changes) {
          bookings += change._tag === "Insert" ? 1 : -1;
        }
        console.log(frame.changes, bookings);
      }),
    ),
  );
});

await Effect.runPromise(demo.pipe(Effect.provide(LocalPipelineEngine.layerMemory(Schedule))));
```

Run `node examples/tour-audit/Changes.ts`. One `Remove` subtracts **one copy**, leaving one booking:

```text
[ { _tag: 'Remove', row: { status: 'booked' } } ] 1
```

`Stream.take(1)` stops after one frame. For a live count, keep listening and save each frame's frontier with the updated count. [Subscriptions](reference/pipeline.md#subscribe) report net changes: a frame can combine several commits, so an insertion and its retraction can cancel out. Keep the inbox history if you need every revision.
