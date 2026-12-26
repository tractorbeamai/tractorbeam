import { DatabaseSync } from "node:sqlite";

import { SqliteClient } from "@effect/sql-sqlite-node";
import {
  desc,
  eq,
  Inbox,
  LocalPipelineEngine,
  Outbox,
  Pipeline,
  Query,
} from "@tractorbeam/pipelines";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

const Documents = Inbox.make("Documents", {
  schema: Schema.Struct({
    id: Schema.String,
    revision: Schema.Int,
    text: Schema.String,
    deleted: Schema.Boolean,
  }),
  key: (document) => `${document.id}:${document.revision}`,
});

const current = Query.from(Documents)
  .distinctOn(
    (d) => d.id,
    (d) => [desc(d.revision)],
  )
  .where((d) => eq(d.deleted, false))
  .select((d) => ({ id: d.id, text: d.text }));

using db = new DatabaseSync(":memory:");
db.exec("CREATE VIRTUAL TABLE pages USING fts5(id UNINDEXED, body)");
const remove = db.prepare("DELETE FROM pages WHERE id = ?");
const insert = db.prepare("INSERT INTO pages VALUES (?, ?)");
const matches = db.prepare("SELECT id FROM pages WHERE pages MATCH ? ORDER BY id");
const search = (term: string) => matches.all(term).map((row) => row.id);

const Index = Outbox.make("Index", {
  query: current,
  to: ({ changes }) =>
    Effect.sync(() => {
      // A replacement can contain both changes in either order.
      for (const { row } of changes) {
        remove.run(row.id);
      }

      for (const { _tag, row } of changes) {
        if (_tag === "Insert") {
          insert.run(row.id, row.text);
        }
      }
    }),
});

const Library = Pipeline.make("Library", {
  inboxes: [Documents],
  outboxes: [Index],
});

const deliveries = Query.from(Index.deliveries).select((d) => ({ tag: d.status._tag }));

const demo = Effect.gen(function* () {
  const library = yield* Library;

  // An insert finishes once its changes are in the outbox. This waits for the index.
  const indexed = library.evaluate(deliveries).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("10 millis"),
      until: (rows) => rows.every(({ tag }) => tag === "Succeeded"),
    }),
  );

  for (const row of [
    { id: "guide", revision: 1, text: "Free returns", deleted: false },
    { id: "faq", revision: 1, text: "Free returns", deleted: false },
    { id: "guide", revision: 3, text: "Paid returns", deleted: false },
    { id: "guide", revision: 2, text: "Free returns by mail", deleted: false },
    { id: "faq", revision: 2, text: "", deleted: true },
  ]) {
    yield* library.evaluate(Documents.insert([row]));
    yield* indexed;
    yield* Console.log(`${row.id}:${row.revision}`, "free", search("free"), "paid", search("paid"));
  }
});

const Live = LocalPipelineEngine.layerSql(Library).pipe(
  Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
);

await Effect.runPromise(demo.pipe(Effect.provide(Live)));
