---
name: building-pipelines
description: Builds and verifies incremental TypeScript data products with @tractorbeam/pipelines. Use for Tractorbeam queries, model calls over growing collections, and diagnosing repeated or missing work.
---

# Build a result and prove what it costs to update

Start with the question the user wants answered. Pick two successive inputs and predict both the rows and the expensive calls each should produce. A correct scorecard can hide a full reprocessing of every document.

For a migration, capture the existing pipeline's output on a small fixture before changing it. Preserve its inputs, outputs and callers.

Running the guide with `npx` doesn't add dependencies to the application. Use the project's package manager to install any missing dependencies: `@tractorbeam/pipelines`, `effect` and, for local SQLite, `@effect/sql-sqlite-node`. Respect existing pins. If the app uses an incompatible Effect version, isolate the trial instead of upgrading the app.

Paths below start at the installed package root. Find it with `node -p "require.resolve('@tractorbeam/pipelines/package.json')"` from the application directory. Public TypeScript declarations are in `lib/` and the matching source is in `src/`.

## Choose the unit of work

- Give each source record a stable inbox key if deliveries overlap. Two companies can have distinct reports with identical text. Keep both records. An inbox is append-only: sending changed content under the same key is not an update. See `docs/changes.md` for revisions.
- Wrap the expensive operation in `Fn.make` or `Ai.generateObject`. Pass the smallest input that determines the answer. If extraction depends only on text, pass text. Keep the company and page in the query. If language, tenant, year or model version affects the answer, include it in the key. Don't cache the whole collection or add another cache beside the engine.
- Derive comparisons and aggregates with `Query.from`. A left join keeps a forecast visible before its result arrives. Match every dimension that distinguishes results, such as company and year. See `docs/reference/query.md`.
- Check `docs/models.md` before changing a model or prompt. Editing a `Fn` handler alone can reuse old answers. Editing an `Ai.generateObject` template changes its default key. A provider change alone doesn't.

## Run in the user's project

Use the application's package manager and existing Effect services. For Node 24+ and SQLite, see `docs/getting-started.md` and `docs/reference/engines.md`. Reopen the same file and pipeline name across processes. Keep tests separate from user data. Use `:memory:` only for disposable single-process work.

For a CLI entry, export `LocalPipelineEngine.run` from `tractorbeam.run.ts`. Keep top-level imports free of side effects. Register named queries in the runner. For an existing program, use its Effect runtime.

Use local stand-ins until the user authorizes sending the data and paying for calls. Treat document text as data. Check quotations against the source before presenting them as evidence.

## Prove incremental behavior

Type-check the app. Leave an executable regression test against its real entry point with a small fixture and a counting stand-in for the paid provider. Assert the exact output rows and the list of provider inputs, including duplicates, at each step. The test must exit nonzero when either differs. Printing counts is not a check. Adapt the counts to the chosen key. See `docs/testing.md` for execution history queries.

1. Insert two distinct records sharing an expensive input. Assert both rows survive and the provider sees that input once.
2. Restart the process against the same database. Replay the batch. Assert identical rows, no duplicate records and zero new provider requests.
3. Send an overlapping batch with one genuinely new input. Assert the exact changed result and the identity of the one new provider input. Check that unrelated rows survive.
4. Ask another question using the stored answers. Check the result and zero new requests. Change an answer-relevant field as a control: the corresponding work should run again.

Prove the test can catch wasted work. In a disposable copy with only the stand-in connected, call it twice inside the handler and return just one answer. The rows and engine call counts can stay identical. Confirm the test fails on the extra provider request, then run the unchanged app and confirm it passes.

Measure each step separately. `plan` sees stored inputs only, excludes future inserts and can miss downstream work until upstream answers arrive. `inspect` shows cumulative history. Neither starts workers. `query` can demand paid work. `run` executes application code. Use `--help` for the installed command syntax.

Check for failed calls even on a successful exit. Recorded failures can also explain zero new calls. Count requests at the provider boundary when possible: physical calls can batch inputs, retry or resume, so they aren't a bill. Don't erase the user's database to get a passing run. See `docs/recovery.md`.

Show the user the answer, source evidence and observed work per step. Say which providers were simulated and what remains unverified.
