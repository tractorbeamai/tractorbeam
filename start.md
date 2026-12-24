# Build with Tractorbeam

Start with the data product the user described. Work in their existing TypeScript application unless they asked for a standalone project. Use public or synthetic inputs for a first trial.

1. Find the application package and check its Node and Effect versions. For a new local project use Node 24 or later, ESM and strict TypeScript. Install `@tractorbeam/pipelines`, `effect` and `@effect/sql-sqlite-node` with the project's package manager. Respect existing version pins. If the app uses an incompatible Effect version, isolate the trial instead of upgrading the app.
2. Run the installed `npx tractorbeam guide` and follow its verification steps. If the installed version predates `guide`, read `node_modules/@tractorbeam/pipelines/README.md` and its public declarations. Use a SQLite file for the restart test.
3. Build one useful result. Before sending data to a paid service, agree on the sample and cost with the user. Use a local substitute if credentials or approval are missing.
4. Show the result and prove what it costs to update. Count requests to the expensive operation across a restart, an overlapping batch with one new input and a new query. Check the actual rows at every step. Report any missing evidence.
