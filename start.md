# Build with Tractorbeam

For a migration, find the existing pipelines and their tests. Start with one that repeats expensive work as data arrives. Capture its output on public or synthetic inputs so you can compare the same inputs before and after migration. For a new project, start with the result the user wants.

1. Find the application package and check its Node and Effect versions. For a new local project use Node 24 or later, ESM and strict TypeScript. Install `@tractorbeam/pipelines`, `effect` and `@effect/sql-sqlite-node` with the project's package manager. Respect existing version pins. If the app uses an incompatible Effect version, isolate the trial instead of upgrading the app.
2. Run the installed `npx tractorbeam guide` and follow its verification steps. If the installed version predates `guide`, read `node_modules/@tractorbeam/pipelines/README.md` and its public declarations. Use a SQLite file for the restart test.
3. Preserve the pipeline's inputs, outputs and callers. Before sending data to a paid service, agree on the sample and cost with the user. Use a local substitute if credentials or approval are missing.
4. Show the result and prove what it costs to update. Count requests to the expensive operation across a restart, an overlapping batch with one new input and a new query. Check the actual rows at every step. Report any missing evidence.
5. Repeat for the remaining pipelines in scope. Leave unrelated code alone.
