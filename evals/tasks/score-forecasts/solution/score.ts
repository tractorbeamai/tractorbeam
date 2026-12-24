import { readFileSync } from "node:fs";

import { SqliteClient } from "@effect/sql-sqlite-node";
import { Fn, Inbox, LocalPipelineEngine, Pipeline, Query, View } from "@tractorbeam/pipelines";
import { Effect, Layer, Schema } from "effect";

import { extract } from "./provider.ts";

const Reports = Inbox.make("Reports", {
  schema: Schema.Struct({
    id: Schema.String,
    company: Schema.String,
    year: Schema.Number,
    kind: Schema.Literals(["forecast", "result"]),
    text: Schema.String,
  }),
  key: (report) => report.id,
});

const Direction = Fn.make("Direction", {
  input: Schema.String,
  output: Schema.Literals(["up", "down", "flat"]),
  run: (text) => Effect.promise(async () => (await extract(text)).direction),
});

const Classified = View.make("Classified", {
  query: Query.from(Reports).select((report) => ({
    company: report.company,
    year: report.year,
    kind: report.kind,
    direction: Direction.call(report.text),
  })),
});

const Scores = Pipeline.make("Scores", {
  inboxes: [Reports],
  functions: [Direction],
  views: [Classified],
});

const live = LocalPipelineEngine.layerSql(Scores).pipe(
  Layer.provide(SqliteClient.layer({ filename: "scores.sqlite" })),
);

const batch = JSON.parse(readFileSync(process.argv[2], "utf8"));
const program = Effect.gen(function* () {
  const scores = yield* Scores;
  yield* scores.evaluate(Reports.insert(batch));
  const { rows } = yield* scores.snapshot(Classified);
  const results = new Map(
    rows
      .filter((r) => r.kind === "result")
      .map((r) => [JSON.stringify([r.company, r.year]), r.direction]),
  );
  return rows
    .filter((r) => r.kind === "forecast")
    .map(({ company, year, direction: predicted }) => {
      const actual = results.get(JSON.stringify([company, year])) ?? null;
      const verdict = actual === null ? "Unresolved" : actual === predicted ? "Met" : "Missed";
      return { company, year, predicted, actual, verdict };
    });
});

console.log(JSON.stringify(await Effect.runPromise(program.pipe(Effect.provide(live)))));
