# Did Caterpillar's forecasts hold up?

Caterpillar expected sales to fall in 2025. Did they? Start with one page from its 2024 annual report. Then add the results in your editor. Tractorbeam reads the new page and compares it with the forecasts it already has.

## Start with the forecast

Use Node.js 24 or later. Download both starters, install their dependencies and open the `predictions` directory:

```sh
mkdir forecasts && cd forecasts &&
  curl -fsSL https://github.com/tractorbeamai/tractorbeam/archive/main.tar.gz |
  tar -xz --strip-components=2 tractorbeam-main/starters &&
  npm install && cd predictions
```

Put your [Reducto](https://reducto.ai) and [OpenAI](https://platform.openai.com) keys in `predictions/.env`:

```sh
REDUCTO_API_KEY=...
OPENAI_API_KEY=...
```

**Each new page costs money.** This run sends the public PDF URL and page number to Reducto, then sends the page text to OpenAI. It normally makes one request to each provider. The answers stay in `predictions.db` on your machine.

```sh
npx tractorbeam run
```

You should see three **Unresolved** forecasts from [page 32](https://s7d2.scene7.com/is/content/Caterpillar/CM20250506-c118a-5d3cb#page=32). A missing result leaves the forecast open. It doesn't count as a miss.

## Add the next report

In [tractorbeam.run.ts](tractorbeam.run.ts), uncomment the line with `kind: "result"`. Both rows say `year: 2025` because that's the year the prediction covers. Save the input and preview the work before paying for it:

```sh
npx tractorbeam run stage
npx tractorbeam plan scorecard
```

Neither command calls a provider. `stage` inserts the report references into the inbox. `plan` sees one answered `ReadPage` and one required. It can't count the new `Extract` input until Reducto returns the text.

```sh
npx tractorbeam run
```

Compare the output with [page 31 of the 2025 report](https://s7d2.scene7.com/is/content/Caterpillar/CM20260430-c61ea-6d76f#page=31). The model identifies directions and extracts supporting text. TypeScript scores the direction, so even a small decline counts as down. Check the linked pages before relying on model output.

| Sales                    | Predicted | Reported      | Verdict |
| ------------------------ | --------- | ------------- | ------- |
| Total sales and revenues | Down      | Up 4%         | Missed  |
| Construction Industries  | Down      | Slightly down | Met     |
| Resource Industries      | Down      | About flat    | Missed  |

## Ask another question

```sh
npx tractorbeam query evidence --metric 'Construction Industries'
```

You should see both source pages and `Physical calls started: 0`. In [Scorecard.ts](Scorecard.ts), the `leftJoin` pairs each forecast with a result for the same company, year and metric. To list only forecasts of falling sales, add this below `scorecard`:

```ts
export const declines = Query.from(scorecard)
  .where((row) => eq(row.predicted, "down"))
  .select((row) => ({ metric: row.metric, actual: row.actual }));
```

Import `declines` in `tractorbeam.run.ts`, add it to `queries: { scorecard, evidence, declines }` and run `npx tractorbeam query declines`. The new query reuses both extractions. Editing the prompt instead can cost another model call per page. Check `npx tractorbeam plan scorecard` first.

## If the results look wrong

`run` stops before scoring if a provider failed or two statements compete for the same metric. `query` reads the requested rows without those checks. Use `npx tractorbeam inspect` for stored failures and `query evidence` to investigate conflicting statements. A successful extraction can also miss a metric.

The inbox keeps every report you add. Removing a line won't remove its rows, and failed calls keep their outcomes. To start over after fixing a key or a source, move `predictions.db` aside. The next run pays for all listed pages again.
