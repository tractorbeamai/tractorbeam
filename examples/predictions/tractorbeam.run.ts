import { SqliteClient } from "@effect/sql-sqlite-node";
import { LocalPipelineEngine, Query } from "@tractorbeam/pipelines";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

import { evidence, extracted, Predictions, Reports, scorecard } from "./Scorecard.ts";
import { Providers } from "./src/Providers.ts";

const reports = [
  {
    company: "Caterpillar",
    year: 2025,
    kind: "forecast",
    url: "https://s7d2.scene7.com/is/content/Caterpillar/CM20250506-c118a-5d3cb",
    page: 32,
  },
  // { company: "Caterpillar", year: 2025, kind: "result", url: "https://s7d2.scene7.com/is/content/Caterpillar/CM20260430-c61ea-6d76f", page: 31 },
] as const;

export default LocalPipelineEngine.run(
  Predictions,
  {
    storage: SqliteClient.layer({ filename: "predictions.db" }),
    providers: Providers,
    queries: { scorecard, evidence },
  },
  Effect.gen(function* () {
    if (process.argv.length > 2 && (process.argv[2] !== "stage" || process.argv.length !== 3)) {
      return yield* Effect.fail("Usage: npx tractorbeam run [stage]");
    }

    const pipeline = yield* Predictions;
    yield* pipeline.evaluate(Reports.insert(reports));

    if (process.argv[2] === "stage") {
      return yield* Console.log(
        "Reports saved. Run npx tractorbeam plan scorecard to preview work.",
      );
    }

    const inputs = yield* pipeline.evaluate(Query.from(Reports).select((r) => r));
    const pages = yield* pipeline.evaluate(extracted);

    if (pages.length !== inputs.length) {
      return yield* Effect.fail(
        "Incomplete extraction. Run npx tractorbeam inspect before scoring.",
      );
    }

    const seen = new Set<string>();

    for (const { company, year, kind, data } of pages) {
      for (const { metric } of data.statements) {
        const key = `${year}:${kind}:${metric}:${company}`;

        if (seen.has(key)) {
          return yield* Effect.fail(
            `Conflicting ${kind} entries for ${company} ${year}: ${metric}. Check the evidence before scoring.`,
          );
        }

        seen.add(key);
      }
    }

    const rows = yield* pipeline.evaluate(scorecard);

    if (!rows.length) {
      return yield* Console.log(
        "No forecasts found. Check the report pages and extraction prompt.",
      );
    }

    yield* Console.table(
      rows.map(({ company, year, metric, predicted, actual }) => {
        const matched = actual === predicted;
        const verdict = matched ? "Met" : "Missed";
        return {
          company,
          year,
          metric,
          predicted,
          actual,
          verdict: actual === null ? "Unresolved" : verdict,
        };
      }),
    );

    for (const row of rows) {
      yield* Console.log(
        `\n${row.metric}: ${row.forecast}\n${row.forecastUrl}#page=${row.forecastPage}`,
      );

      if (row.result !== null) {
        yield* Console.log(`${row.result}\n${row.resultUrl}#page=${row.resultPage}`);
      }
    }
  }),
);
