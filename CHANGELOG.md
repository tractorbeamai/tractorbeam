# Changelog

## 0.1.0-beta.2

### 🚀 Features

- **cli**:
  - Run `npx @tractorbeam/pipelines guide` before installing the SDK or creating a pipeline. · by **Wade Fletcher** in [#17](https://github.com/tractorbeamai/tractorbeam/pull/17) ([0ab529b](https://github.com/tractorbeamai/tractorbeam/commit/0ab529bb320282b490df12f03974e5c59322b458))
  - Add `--json` to `plan`, `query` and `inspect` to check planned work, result rows and execution history from a script. · by **Wade Fletcher** in [#17](https://github.com/tractorbeamai/tractorbeam/pull/17) ([0ab529b](https://github.com/tractorbeamai/tractorbeam/commit/0ab529bb320282b490df12f03974e5c59322b458))
  - Use `run --json` to send the execution report to stderr while keeping application output on stdout. · by **Wade Fletcher** in [#17](https://github.com/tractorbeamai/tractorbeam/pull/17) ([0ab529b](https://github.com/tractorbeamai/tractorbeam/commit/0ab529bb320282b490df12f03974e5c59322b458))
- **agents**:
  - Check that a restart makes no new provider requests and an overlapping batch processes only new inputs. The guide shows how to catch duplicate requests even when the result rows look right. · by **Wade Fletcher** in [#17](https://github.com/tractorbeamai/tractorbeam/pull/17) ([0ab529b](https://github.com/tractorbeamai/tractorbeam/commit/0ab529bb320282b490df12f03974e5c59322b458))
  - Read the [guides and API reference](https://github.com/tractorbeamai/tractorbeam/tree/v0.1.0-beta.2/docs) in the installed package's `docs/` directory, alongside the matching source and declarations. · by **Wade Fletcher** in [#17](https://github.com/tractorbeamai/tractorbeam/pull/17) ([0ab529b](https://github.com/tractorbeamai/tractorbeam/commit/0ab529bb320282b490df12f03974e5c59322b458))
- **examples**:
  - Copy any of the [11 standalone projects](https://github.com/tractorbeamai/tractorbeam/tree/v0.1.0-beta.2/examples) and run `npm install` and `npm run dev`. Try [trace mining](https://github.com/tractorbeamai/tractorbeam/tree/v0.1.0-beta.2/examples/trace-mining) without API keys. · by **Wade Fletcher** in [#17](https://github.com/tractorbeamai/tractorbeam/pull/17) ([0ab529b](https://github.com/tractorbeamai/tractorbeam/commit/0ab529bb320282b490df12f03974e5c59322b458))

[View changes on GitHub](https://github.com/tractorbeamai/tractorbeam/compare/v0.1.0-beta.1...v0.1.0-beta.2)

## 0.1.0-beta.1

The first public release of `@tractorbeam/pipelines`. Write a model call once in TypeScript and reuse its answers across queries and process restarts. [Classify three failures with two calls](https://github.com/tractorbeamai/tractorbeam/blob/v0.1.0-beta.1/packages/pipelines/README.md#classify-each-message-once) without an API key.

### 🚀 Features

- **pipelines**: Send records to an inbox, call functions from `Query.from` and keep answers in SQLite. Use `plan` to estimate work on stored inputs, `query` to read a named result and `inspect` to see recorded calls. · by **Wade Fletcher** in [#9](https://github.com/tractorbeamai/tractorbeam/pull/9) ([5e318f2](https://github.com/tractorbeamai/tractorbeam/commit/5e318f214f2b16860066647587999e2f7415d80c))
- **examples**: Compare [Caterpillar's sales forecasts](https://github.com/tractorbeamai/tractorbeam/tree/v0.1.0-beta.1/starters/predictions) with results from the next annual report. Adding the results reuses the forecasts you already extracted. · by **Wade Fletcher** in [#13](https://github.com/tractorbeamai/tractorbeam/pull/13) ([d0e0d25](https://github.com/tractorbeamai/tractorbeam/commit/d0e0d25ec3df364b9c0b7a275550ef8ed84642d6))
