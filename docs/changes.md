# Follow changes to a query result

To keep a dashboard up to date, you can subscribe to a query result. You receive the current rows once, then the changes. Each update tells you which rows to add and which to remove, so you don't have to reload the whole dashboard every time something changes.

Consider a support team that reviews rescheduled appointments. If an assistant tells a customer it moved their tour but both appointments are still booked, you'd like someone to review the conversation. If the booking system cancels the original tour a moment later, there's no reason to keep the reply in the review queue.

There are two questions here. What did the assistant promise? Which appointments are still booked? A model can read the conversation once to answer the first question. For the second, you can write a query over the booking records. As those records change, Tractorbeam tells you which replies to add to the queue and which to remove.

Run the [offline tour audit](../examples/tour-audit/src/TourDemo.ts) inside a copy of `examples/tour-audit`. It uses a fixed model response and needs no API key.

```sh
npm install
npm run dev
```

The [audit](../examples/tour-audit/src/TourAudit.ts) reads the assistant's promise once. Four booking records arrive, one at a time. Watch what happens to turn 6 of `tour-17`:

| Booking record             | Review queue                                   |
| -------------------------- | ---------------------------------------------- |
| `4pm` revision 1: booked   | Still waiting for the `3pm` record.            |
| `3pm` revision 2: booked   | `Insert` the reply. Both tours are booked.     |
| `3pm` revision 3: canceled | `Remove` the same reply. Only `4pm` is booked. |
| `3pm` revision 1: booked   | No change. Revision 3 still wins.              |

That `Remove` is a **retraction**. The reply still exists, but it no longer belongs in the review queue. No one deleted a row from either inbox. And when an older booking arrives last, the [source's revision number](concepts/time-and-changing-data.md) tells us that the cancellation still stands.

The scenario comes from a [course trace and reviewer note](https://github.com/ai-evals-course/recipe-chatbot/blob/e08dec083c32e4e300dd87d9439661cf815039c4/lesson-4/nurtureboss_traces_labeled.json#L983-L1280). The conversation alone can't establish the state of the original appointment. The demo adds a fictional booking feed to detect current duplicates. It can't tell you who caused them.

## Choose the current booking

To see how to apply those changes in your own application, let's build a smaller dashboard that shows the number of active bookings. We'll use the same rule as the audit to decide which bookings count. A sender might retry an old delivery, so we need the latest revision from the booking system even when it isn't the last message we received.

Put the TypeScript snippets below in `examples/tour-audit/src/Changes.ts` in order. They reuse the demo's `Tours` inbox.

```ts
import { SqliteClient } from "@effect/sql-sqlite-node";
import { LocalPipelineEngine, Pipeline, Query, View, desc, eq } from "@tractorbeam/pipelines";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { Tours } from "./TourAudit.ts";

const latest = Query.from(Tours)
  .distinctOn(
    (t) => t.id,
    (t) => [desc(t.revision)],
  )
  .select((t) => t);
```

[`distinctOn`](reference/query.md#distincton) picks the largest revision for each ID, regardless of arrival order. Each revision must be unique within its ID.

## Filter after choosing the winner

We want tours whose **latest** status is `booked`. If we asked for the latest record with status `booked` instead, we'd filter out the cancellation before comparing revisions. The dashboard would still count the 3pm appointment at revision 2.

```ts
const booked = Query.from(latest)
  .where((t) => eq(t.status, "booked"))
  .select((t) => ({ status: t.status }));
```

The audit needs the IDs to check the two appointments mentioned in a particular conversation. Our dashboard only needs to count bookings, so we keep just `status`. What happens when two appointments produce identical rows?

## Read a snapshot

Register the query as a [view](reference/view.md) so you can load the count at any time and follow changes to it.

```ts
const Booked = View.make("Booked", { query: booked });
const Schedule = Pipeline.make("Schedule", {
  inboxes: [Tours],
  views: [Booked],
});
```

Send both bookings together and wait for the view to catch up. A snapshot gives you the rows.

```ts
const load = Effect.gen(function* () {
  const schedule = yield* Schedule;
  const bookings = Tours.insert([
    { id: "4pm", revision: 1, status: "booked" },
    { id: "3pm", revision: 2, status: "booked" },
  ]);
  yield* schedule.evaluate(bookings);
  return yield* schedule.snapshot(Booked);
});
```

When we run `load`, it returns `[{ status: "booked" }, { status: "booked" }]`. Each copy represents a different appointment. The number of copies of a row is its **multiplicity**. Here it's two, so the length of the list gives us the right count. Converting the statuses to a set would lose one booking.

## Follow changes

What if someone cancels a tour between the time the dashboard loads and the time it starts listening for updates? If we only listened for new changes, we'd miss the cancellation and keep showing two bookings.

`subscribe` avoids that gap by sending the current rows first. Start the count at zero, add one for each `Insert` and subtract one for each `Remove`. To try it, cancel the original tour as soon as the first group arrives.

```ts
const demo = Effect.gen(function* () {
  const schedule = yield* Schedule;
  yield* load;
  const cancellation = Tours.insert([{ id: "3pm", revision: 3, status: "canceled" }]);

  let bookings = 0;
  yield* schedule.subscribe(Booked).pipe(
    Stream.take(2),
    Stream.runForEach((changes) =>
      Effect.gen(function* () {
        for (const change of changes) {
          bookings += change._tag === "Insert" ? 1 : -1;
        }
        console.log(changes, bookings);

        if (bookings === 2) {
          yield* schedule.evaluate(cancellation);
        }
      }),
    ),
  );
});

const live = LocalPipelineEngine.layerSql(Schedule).pipe(
  Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
);

await Effect.runPromise(demo.pipe(Effect.provide(live)));
```

Run `node examples/tour-audit/src/Changes.ts`. The first group holds both bookings. Then one `Remove` subtracts **one copy**, leaving one booking:

```text
[
  { _tag: 'Insert', row: { status: 'booked' } },
  { _tag: 'Insert', row: { status: 'booked' } }
] 2
[ { _tag: 'Remove', row: { status: 'booked' } } ] 1
```

`Stream.take(2)` stops the example there. For a live dashboard, keep listening. If the dashboard disconnects, start the count at zero again with a new subscription, which begins with every current row.

[Subscriptions](reference/pipeline.md#subscribe) report net changes. A group can combine several commits, so a booking added and canceled between updates might never appear on the dashboard. That's fine for a current count. If you need to know every revision a booking went through, keep the inbox history.
