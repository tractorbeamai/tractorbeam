# Find the pages behind a name

Where does Caterpillar mention Solar Turbines? This starter reads three pages from two public PDFs, builds a directory of the companies, brands, products and places they name, and looks one up. Each match comes back with its source: the PDF, the page number and the sentence that contains the name.

You need Node.js 24 or later, a [Reducto](https://reducto.ai) API key and an [OpenAI](https://platform.openai.com) API key.

## Run it

Copy this directory out of the repository and install:

```sh
mkdir context-library && cd context-library
curl -fsSL https://github.com/tractorbeamai/tractorbeam/archive/main.tar.gz |
  tar -xz --strip-components=3 tractorbeam-main/starters/context
npm install
```

Put your keys in `.env`, which `.gitignore` already excludes:

```sh
REDUCTO_API_KEY=...
OPENAI_API_KEY=...
```

Then look up a name:

```sh
npx tractorbeam run "Solar Turbines"
```

**The first run costs money.** It sends the PDF URLs to Reducto, which parses pages 9 and 61 of the [annual report](https://s7d2.scene7.com/is/content/Caterpillar/CM20250506-c118a-5d3cb) and page 1 of the [fact sheet](https://s7d2.scene7.com/is/content/Caterpillar/CM20220311-3557f-0e839). It then sends the text of each distinct page to OpenAI for a summary, topics and names. Everything else stays on your machine, in `context.db`.

## Ask a second question

```sh
npx tractorbeam plan lookup --name Chevron
npx tractorbeam query lookup --name Chevron
npx tractorbeam inspect
```

After a successful first run, `plan` shows `0` under `required` for both functions. `query` prints the matching rows, including the full page text, and reports `Physical calls started: 0`. `inspect` shows the calls recorded across runs. Neither `plan` nor `inspect` needs provider keys.

Try changing the prompt in [`src/Library.ts`](src/Library.ts), then run `npx tractorbeam plan` again. Look at `Extract` to see how many distinct texts need new answers. Undo the edit before running `query` or `run` unless you want to pay for those calls. The plan only sees pages already in the database. It can't predict pages that `run` will insert.

Pick any other name from the directory. `lookup` matches the exact name and doesn't resolve aliases. The model classifies each page separately, so one name can appear as a company on one page and a brand on another.

## Build another index

The catalog keeps every topic the model found. Add an index over them to the end of [`src/Library.ts`](src/Library.ts):

```ts
export const topics = Query.from(Catalog)
  .unnest((p) => ({ topic: p.metadata.topics }))
  .groupBy((p) => ({ topic: p.topic }))
  .aggregate(() => ({ pages: count() }));
```

In [`tractorbeam.run.ts`](tractorbeam.run.ts), import `topics` from `./src/Library.ts` and print it after the directory:

```ts
yield * Console.table(yield * library.evaluate(topics));
```

Run `npx tractorbeam run Chevron` again. You get a new index and still no new extraction attempts, because the query reads answers you already have. To separate a name's roles, add `kind: m.kind` to the keys that `directory` groups by.

## Add a page

Add a page number or another public PDF to `documents` in [`tractorbeam.run.ts`](tractorbeam.run.ts). The next run pays only for the pages it hasn't read.

- Pages accumulate. Removing one from the list leaves its results in the catalog.
- Each URL and page number is read once. If the PDF behind a URL changes, the catalog keeps the text it first read. Inserting different rows under a batch ID you've already used has no effect either: the first contents win.
- Moving `context.db` aside starts over and pays for every page again.

## Tell a failure from an empty result

`Pages mentioning Chevron: 0` from `run` means every page was read and none of them named it. If Reducto or OpenAI failed on any page, the program prints the calls that didn't finish and exits with an error instead of printing matches. The `query` command skips that check, so use `inspect` to investigate missing results. A failed call stays recorded, so fix the cause, move `context.db` aside and run again.

If a key is missing, the program names the variable and stops before it creates `context.db` or contacts a provider.

## Where things are

| File | What it holds |
| --- | --- |
| [`src/Library.ts`](src/Library.ts) | Your application: the extraction prompt, the catalog and the queries over it |
| [`src/Pages.ts`](src/Pages.ts) | The inbox of pages and the function that reads one |
| [`src/Providers.ts`](src/Providers.ts) | The Reducto client that turns a URL and page number into text |
| [`tractorbeam.run.ts`](tractorbeam.run.ts) | The documents to read, the model, the database and the printed output |

To use a different parser or model, change `src/Providers.ts` or the `Model` layer in `tractorbeam.run.ts`. The queries stay the same. TypeScript reports an error on `providers` if you leave out a service that your functions need. Learn how they work in the [Tractorbeam docs](https://github.com/tractorbeamai/tractorbeam/tree/main/docs).
