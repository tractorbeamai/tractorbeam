# Package boundaries and filenames

- Keep a helper beside its caller. Use `src/internal/` for implementation code that needs its own file or serves several modules within the package. A service, class or `export` alone doesn't make a module public.
- Put contracts that consumers import directly in `src/`. Package exports map `./*` to `./src/*.ts` and block `./internal/*` and direct `index` imports. Add a matching `null` export for each nested `internal/` directory. Never import another package's internals by relative path. An unstable contract like `SnapshotStorage` can still be public.
- Name connector packages `@tractorbeam/connect-<provider>`.
- Use PascalCase for named modules (`PipelineEngine.ts`, `SqlPipelineEngine.ts`) and their test subjects (`QuerySemantics.test.ts`, `Local.types.ts`). Use lower camel case under `src/internal/` (`snapshotEngine.ts`, `zSet.ts`), even when a file defines a class or service.
- Use lower camel case for test helpers and setup files (`generatedQueries.ts`, `setup.ts`). Keep `index.ts` for package exports.

# Effect

- Prefer public Effect APIs over custom implementations when they fit, even when Effect marks them `unstable`.

# Engine implementations

- Treat SQLite as the reference implementation of the programming model in [ENGINE.md](ENGINE.md). Favor clear, correct behavior that other engines can test against. Keep production throughput optimizations in the production engine, even when SQLite could run the same query faster with a specialized path.

# Tests

- Prefer `@effect/vitest` property tests for behavior. For schema, AST, parser and narrowing changes, generate the structures as well as the values. Keep compile-time fixtures for inference and rejected programs.
