# Find the pages behind a company name

Where does Caterpillar mention Solar Turbines? Build an entity directory from two public PDFs, then look up a name to see the sentence that mentions it and a link to the page. If the extracted name doesn't appear verbatim, the example shows a labeled page summary instead. The lookup returns the full page text too, so an agent can read the original passage.

Use Node.js 26.15.1 and pnpm 12.28.0. Set `REDUCTO_API_KEY` and `OPENAI_API_KEY` in your shell. From the repository root:

```sh
pnpm install
pnpm -C examples/context dev "Solar Turbines"
pnpm -C examples/context dev Chevron
```

The first run sends the PDF URLs to Reducto to parse pages 9 and 61 of the [annual report](https://s7d2.scene7.com/is/content/Caterpillar/CM20250506-c118a-5d3cb) and page 1 of the [fact sheet](https://s7d2.scene7.com/is/content/Caterpillar/CM20220311-3557f-0e839). OpenAI reads each distinct page text to extract names, topics and a summary. Both services charge for usage.

The second run should print `New extraction attempts: 0`. SQLite keeps the parsed text and model results in `examples/context/context.db`. Pick any exact name from the directory. The model can label the same name as a company on one page and a brand on another.

## Build another index

Open [Library.ts](src/Library.ts). Try grouping the directory by both `name` and `kind`, or expand `metadata.topics` instead of `metadata.entities`. Both queries use the same catalog without another model call.

Add a page number to [ContextDemo.ts](src/ContextDemo.ts) to index another page. The inbox is append-only: removing a page from the list leaves its results in SQLite. The example treats each URL and page number as immutable. To refresh a changed PDF or retry a recorded failure, move `context.db` aside before running again. A fresh database repeats the paid work.
