# Tractorbeam

Keep answers over documents, conversations and agent traces up to date without paying for the same model call twice.

You write model calls as TypeScript functions and describe the results you want as queries. Tractorbeam runs a function for inputs it hasn't answered, records each answer and updates your results as data arrives. Ask a new question tomorrow and it reuses the answers you already paid for.

## Give this to your coding agent

> Move the pipelines in this project to Tractorbeam using `npx @tractorbeam/pipelines guide`.

## Install locally

```sh
npm install @tractorbeam/pipelines effect @effect/sql-sqlite-node
```

Tractorbeam is in beta. The engine runs in one Node.js process and keeps its state in SQLite.

## Start here

- [Predictions](examples/predictions/README.md): did Caterpillar's sales forecasts hold up? Add the next annual report, see which predictions came true and check the source pages. Only the new page needs a model call.
- [Context library](examples/context/README.md): read public PDFs with Reducto and OpenAI, build a directory of the names they mention and find the page behind each one. The second question makes no new model calls. You need your own API keys.
- [Getting started](docs/getting-started.md): build a pipeline one step at a time. It needs no API key.
- [What is Tractorbeam?](docs/README.md): the problem it solves, the concepts, guides and API reference.
- [Examples](examples/README.md): copy one directory, run `npm install` and `npm run dev`. Start with trace mining or search if you don't have API keys.

## In this repository

| Path | Contents |
| --- | --- |
| [`packages/pipelines`](packages/pipelines) | The npm package: the programming model and the local engine |
| [`examples`](examples) | Standalone projects to copy and change |
| [`docs`](docs) | Guides, concepts and reference |
| [`ENGINE.md`](ENGINE.md) | What any engine must guarantee |
| [`LOCAL_PIPELINE_ENGINE.md`](LOCAL_PIPELINE_ENGINE.md) | How the local engine works |

[CONTRIBUTING.md](CONTRIBUTING.md) covers development and releases.

## License

[Apache-2.0](LICENSE)
