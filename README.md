# Tractorbeam

Keep answers over documents, conversations and agent traces up to date without paying for the same model call twice.

You write model calls as TypeScript functions and describe the results you want as queries. Tractorbeam runs a function for inputs it hasn't answered, records each answer and updates your results as data arrives. Ask a new question tomorrow and it reuses the answers you already paid for.

## Give your coding agent a product to build

Share [the agent quickstart](start.md) with a question you care about. For example:

> Use `@tractorbeam/pipelines` to track what companies predict and compare it with later results. Start with Caterpillar's public annual reports. Show me which forecasts held up, the pages behind each verdict and what you had to process when you added the second report. Check that a restart costs no new model calls.

For another starting point, ask for a directory of companies mentioned in public documents or a breakdown of recurring failures across agent traces. Ask the agent to verify both the answer and the work it took to update it.

## Install locally

```sh
npm install @tractorbeam/pipelines effect @effect/sql-sqlite-node
```

Tractorbeam is in beta. The engine runs in one Node.js process and keeps its state in SQLite.

## Start here

- [Predictions starter](starters/predictions/README.md): did Caterpillar's sales forecasts hold up? Add the next annual report, see which predictions came true and check the source pages. Only the new page needs a model call.
- [Context library starter](starters/context/README.md): read public PDFs with Reducto and OpenAI, build a directory of the names they mention and find the page behind each one. The second question makes no new model calls. You need your own API keys.
- [Getting started](docs/getting-started.md): build a pipeline one step at a time. It needs no API key.
- [What is Tractorbeam?](docs/README.md): the problem it solves, the concepts, guides and API reference.
- [Examples](examples): offline programs for trace mining, search, product reviews and changing records.

## In this repository

| Path | Contents |
| --- | --- |
| [`packages/pipelines`](packages/pipelines) | The npm package: the programming model and the local engine |
| [`starters`](starters) | Two projects to copy and change, with shared PDF and model clients |
| [`docs`](docs) | Guides, concepts and reference |
| [`ENGINE.md`](ENGINE.md) | What any engine must guarantee |
| [`LOCAL_PIPELINE_ENGINE.md`](LOCAL_PIPELINE_ENGINE.md) | How the local engine works |

[CONTRIBUTING.md](CONTRIBUTING.md) covers development and releases.

## License

[Apache-2.0](LICENSE)
