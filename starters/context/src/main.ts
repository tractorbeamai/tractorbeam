import { OpenAiClient, OpenAiLanguageModel } from "@effect/ai-openai";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { LocalPipelineEngine, Query } from "@tractorbeam/pipelines";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";

import { directory, Extract, Library, lookup } from "./Library.ts";
import { Pages, ReadPage } from "./Pages.ts";
import { Reducto } from "./Providers.ts";

const documents = [
  { url: "https://s7d2.scene7.com/is/content/Caterpillar/CM20250506-c118a-5d3cb", pages: [9, 61] },
  { url: "https://s7d2.scene7.com/is/content/Caterpillar/CM20220311-3557f-0e839", pages: [1] },
];

const demo = Effect.gen(function* () {
  const library = yield* Library;
  const name = process.argv[2] ?? "Solar Turbines";
  const attempts = Query.from(Extract.physicalCalls).select((c) => ({ id: c.physicalCallId }));
  const before = yield* library.evaluate(attempts);

  for (const { url, pages } of documents) {
    for (const page of pages) {
      yield* library.evaluate(Pages.insert([{ url, page }]), { id: `${url}#page=${page}` });
    }
  }

  const after = yield* library.evaluate(attempts);
  yield* Console.log(`New extraction attempts: ${after.length - before.length}`);

  const downloads = yield* library.evaluate(
    Query.from(ReadPage.logicalCalls).select((c) => ({ status: c.status })),
  );

  const extractions = yield* library.evaluate(
    Query.from(Extract.logicalCalls).select((c) => ({ status: c.status._tag })),
  );

  const incomplete = downloads.filter((c) => !Predicate.isTagged(c.status, "Succeeded"));

  if (incomplete.length || extractions.some((c) => c.status !== "Succeeded")) {
    yield* Console.error(
      "Incomplete downloads:",
      incomplete.map((c) => c.status),
      "Extraction results:",
      extractions,
    );

    yield* Console.error(
      "Incomplete index. Check the PDF URLs and both API keys, move context.db aside and run again.",
    );

    process.exitCode = 1;
    return;
  }

  const entities = yield* library.evaluate(directory);
  yield* Console.table(entities);
  const matches = yield* library.evaluate(lookup(name));
  yield* Console.log(`Pages mentioning ${name}: ${matches.length}`);
  const sentences = new Intl.Segmenter("en", { granularity: "sentence" });

  for (const match of matches) {
    const text = match.text.replace(/\s+/g, " ");
    const evidence = Array.from(sentences.segment(text)).find((s) => s.segment.includes(name));
    yield* Console.log(`${match.kind} · ${match.url}#page=${match.page}`);
    yield* Console.log(evidence ? evidence.segment.trim() : `Page summary: ${match.summary}`);
  }
});

const Model = OpenAiLanguageModel.layer({ model: "gpt-4o-mini", config: { store: false } }).pipe(
  Layer.provide(OpenAiClient.layerConfig({ apiKey: Config.Redacted("OPENAI_API_KEY") })),
);

const Live = LocalPipelineEngine.layerSql(Library).pipe(
  Layer.provide([Model, Reducto, SqliteClient.layer({ filename: "context.db" })]),
  Layer.provide(FetchHttpClient.layer),
);

await Effect.runPromise(
  demo.pipe(
    Effect.provide(Live),
    Effect.catchTag("ConfigError", ({ message }) => {
      process.exitCode = 1;
      return Console.error(`Set REDUCTO_API_KEY and OPENAI_API_KEY in .env. ${message}`);
    }),
  ),
);
