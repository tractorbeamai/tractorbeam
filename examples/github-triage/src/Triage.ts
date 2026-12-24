import { SqliteClient } from "@effect/sql-sqlite-node";
import {
  Connection,
  desc,
  eq,
  Fn,
  Inbox,
  LocalPipelineEngine,
  Pipeline,
  Query,
  View,
} from "@tractorbeam/pipelines";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const Work = Connection.make("Work", Inbox.Webhooks);
const Deliveries = Inbox.webhook("Deliveries", Work);

const Issue = Schema.Struct({
  node_id: Schema.String,
  title: Schema.String,
  state: Schema.Literals(["open", "closed"]),
});

const Payload = Schema.fromJsonString(Schema.Struct({ action: Schema.String, issue: Issue }));
const decode = Schema.decodeUnknownEffect(Payload);
const encode = Schema.encodeEffect(Payload);

const DecodeIssue = Fn.make("DecodeIssue", {
  input: Inbox.Delivery,
  output: Schema.Struct({ id: Schema.String, title: Schema.String, open: Schema.Boolean }),
  error: Schema.TaggedStruct("InvalidIssue", { deliveryId: Schema.String }),
  deterministic: true,
  run: ({ id, body }) =>
    decode(new TextDecoder().decode(body)).pipe(
      Effect.mapBoth({
        onSuccess: ({ action, issue }) => ({
          id: issue.node_id,
          title: issue.title,
          open: action !== "deleted" && issue.state === "open",
        }),
        onFailure: () => ({ _tag: "InvalidIssue" as const, deliveryId: id }),
      }),
    ),
});

const decoded = Query.from(Deliveries)
  .where((d) => eq(d.event, "issues"))
  .select((d) => ({ offset: d.offset, issue: DecodeIssue.call(d) }));

const Backlog = View.make("Backlog", {
  query: Query.from(decoded)
    .distinctOn(
      (d) => d.issue.id,
      (d) => [desc(d.offset)],
    )
    .where((d) => eq(d.issue.open, true))
    .select((d) => ({ id: d.issue.id, title: d.issue.title })),
});

const Triage = Pipeline.make("Triage", {
  inboxes: [Deliveries],
  functions: [DecodeIssue],
  views: [Backlog],
});

function delivery(offset: bigint, action: string, issue: typeof Issue.Type) {
  return encode({ action, issue }).pipe(
    Effect.map((body) => ({
      endpoint: "work",
      id: `delivery-${offset}`,
      offset,
      event: "issues",
      body: new TextEncoder().encode(body),
    })),
  );
}

const bug = { node_id: "I_7", title: "Export fails", state: "open" } as const;
const request = { node_id: "I_8", title: "Add CSV export", state: "open" } as const;

const samples = Stream.make(
  delivery(1n, "opened", bug),
  delivery(2n, "opened", request),
  delivery(3n, "edited", { ...bug, title: "Export fails for empty reports" }),
  delivery(4n, "closed", { ...bug, state: "closed" }),
  delivery(5n, "deleted", request),
).pipe(
  Stream.mapEffect((event) => event),
  Stream.orDie,
);

const demo = Effect.gen(function* () {
  const triage = yield* Triage;
  const deliveries = yield* Deliveries;

  yield* Stream.runForEach(deliveries, (event) =>
    Effect.gen(function* () {
      yield* triage.evaluate(Deliveries.insert([event]));
      const { rows } = yield* triage.snapshot(Backlog);
      yield* Effect.log(`Backlog after ${event.id}`, rows);
    }),
  );
});

const Engine = LocalPipelineEngine.layerSql(Triage).pipe(
  Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
);

const LocalInbox = Deliveries.Live.pipe(
  Layer.provide(Layer.succeed(Work, { deliveries: samples })),
);

await Effect.runPromise(demo.pipe(Effect.provide(Layer.merge(LocalInbox, Engine))));
