# Changelog

## 0.1.0-beta.3

### 🚨 Breaking changes

- **pipelines**:
  - **storage**:
    - Start with a fresh SQLite file. Files from earlier versions no longer open, and calls recorded in them run again · by **Wade Fletcher** in [#23](https://github.com/tractorbeamai/tractorbeam/pull/23) ([f24e75c](https://github.com/tractorbeamai/tractorbeam/commit/f24e75c35f2c5f839d26258922832c74d766884a))
  - **query**:
    - Replace `semiJoin` with `whereExists` and `antiJoin` with `whereNotExists` · by **Wade Fletcher** in [#23](https://github.com/tractorbeamai/tractorbeam/pull/23) ([f24e75c](https://github.com/tractorbeamai/tractorbeam/commit/f24e75c35f2c5f839d26258922832c74d766884a))
    - Replace `latestBy(key, order)` with `distinctOn(key, (r) => [desc(...)])`, which keeps the first row in the order you give · by **Wade Fletcher** in [#23](https://github.com/tractorbeamai/tractorbeam/pull/23) ([f24e75c](https://github.com/tractorbeamai/tractorbeam/commit/f24e75c35f2c5f839d26258922832c74d766884a))
    - Replace `extend` with a `select` that spreads the row, then read it with `Query.from` · by **Wade Fletcher** in [#23](https://github.com/tractorbeamai/tractorbeam/pull/23) ([f24e75c](https://github.com/tractorbeamai/tractorbeam/commit/f24e75c35f2c5f839d26258922832c74d766884a))
    - Replace `when(test, a).otherwise(b)` with `caseWhen(test, a).else(b)` · by **Wade Fletcher** in [#23](https://github.com/tractorbeamai/tractorbeam/pull/23) ([f24e75c](https://github.com/tractorbeamai/tractorbeam/commit/f24e75c35f2c5f839d26258922832c74d766884a))
  - **views**:
    - Read rows straight from `snapshot(view)`, which no longer returns `{ rows, cursor }` · by **Wade Fletcher** in [#27](https://github.com/tractorbeamai/tractorbeam/pull/27) ([b473d87](https://github.com/tractorbeamai/tractorbeam/commit/b473d87ae9976d0bced23a734c1f652387eea1e7))
    - Call `subscribe(view)` without a cursor. It sends every current row first and can't resume. `InvalidCursor`, `Snapshot` and `Frame` are gone · by **Wade Fletcher** in [#27](https://github.com/tractorbeamai/tractorbeam/pull/27) ([b473d87](https://github.com/tractorbeamai/tractorbeam/commit/b473d87ae9976d0bced23a734c1f652387eea1e7))
    - Expect a row from a global aggregate before the first insert, such as a count of 0 · by **Wade Fletcher** in [#27](https://github.com/tractorbeamai/tractorbeam/pull/27) ([b473d87](https://github.com/tractorbeamai/tractorbeam/commit/b473d87ae9976d0bced23a734c1f652387eea1e7))
  - **inbox**:
    - Expect an insert to return before a call that a later insert requested first, if an installed query fails over the earlier inputs alone · by **Wade Fletcher** in [#27](https://github.com/tractorbeamai/tractorbeam/pull/27) ([b473d87](https://github.com/tractorbeamai/tractorbeam/commit/b473d87ae9976d0bced23a734c1f652387eea1e7))

### 🚀 Features

- **pipelines**:
  - **query**: Test a value against a list with `inArray` · by **Wade Fletcher** in [#23](https://github.com/tractorbeamai/tractorbeam/pull/23) ([f24e75c](https://github.com/tractorbeamai/tractorbeam/commit/f24e75c35f2c5f839d26258922832c74d766884a))

### 🐞 Bug fixes

- **pipelines**:
  - retry temporary gateway errors from HTTP workers · by **Wade Fletcher** in [#26](https://github.com/tractorbeamai/tractorbeam/pull/26) ([ca14345](https://github.com/tractorbeamai/tractorbeam/commit/ca143457cbd1d81f768f34e65fd77b80d4d73973))
  - Retry Cloudflare gateway errors, such as 524, from HTTP workers · by **Wade Fletcher** in [#33](https://github.com/tractorbeamai/tractorbeam/pull/33) ([27a2465](https://github.com/tractorbeamai/tractorbeam/commit/27a2465af710149897a5a63cdf4c2cbc5204237c))

### ⚡ Performance

- **pipelines**:
  - **storage**:
    - Run about half as much generated SQL text for the same queries · by **Wade Fletcher** in [#29](https://github.com/tractorbeamai/tractorbeam/pull/29) ([5d267e2](https://github.com/tractorbeamai/tractorbeam/commit/5d267e2b29a2943bf1e097ec7730e3bbce7c6c5f))
    - Run inserts about a quarter to a third faster by rereading and copying fewer rows · by **Wade Fletcher** in [#30](https://github.com/tractorbeamai/tractorbeam/pull/30) ([0b5be0c](https://github.com/tractorbeamai/tractorbeam/commit/0b5be0c62f648545eb41cfd0b140e7111845e7e7))

[View changes on GitHub](https://github.com/tractorbeamai/tractorbeam/compare/v0.1.0-beta.2...v0.1.0-beta.3)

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
