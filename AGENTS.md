# Design preferences

### Product

- Before designing an SDK feature, choosing an example or writing user-facing docs, pick the reader's decision from [Who the docs are for](docs/AGENTS.md#who-the-docs-are-for). For an introduction, lead with the workload and why it matters before showing the API.
- Start with user-facing TypeScript. Work backward from the ideal user experience.
- Prioritize real, expensive, continuously running computations over infrastructure demonstrations.
- Make the programming model useful on any engine that honors [ENGINE.md](ENGINE.md).
- Preserve the information necessary for future optimizations without exposing optimization machinery to users.
- Make execution inspectable through ordinary queries. Users shouldn't have to build accounting systems, dead-letter queues or custom infrastructure.
- Prefer expressiveness over preventing every potentially expensive or pathological program.
- Treat cost visibility as a first-class product feature.

### Programming model

- Keep declarative queries on the data side of the boundary and imperative TypeScript on the control-flow side.
- Build queries with syntax that closely follows SQL, and name operations after their SQL keywords, such as `unionAll` for `UNION ALL`. Write each query out in full. Name a subquery with a `const`, as `WITH` does, instead of building queries from helper functions.
- Start queries with `Query.from(...)`.
- Add general-purpose primitives before specialized convenience methods. Prefer composing `distinct` and `count` over inventing `countDistinct`, for example.
- Let ordinary TypeScript values represent reusable query definitions.
- Treat materialization as a logical demand decision.
- Make inboxes append-only. Express CDC interpretation in user space.
- Treat expensive function execution as part of the relational computation.
- Allow imperative control flow to sacrifice advance optimization without sacrificing durable execution.
- Preserve multiplicity, sharing and time invariance.

### Effect

- Study Effect's own implementation before inventing an abstraction.
- Prefer adopting Effect's vocabulary, module layout, object shapes and service patterns.
- Use unstable Effect APIs when they fit.
- Keep service operations free of additional requirements. Capture dependencies during construction.
- Prefer `Schema`, `Result`, `Option`, `Match`, `Layer`, `Schedule`, RPC and other existing primitives over local equivalents.
- Distinguish genuine product differences from accidental deviations from Effect.
- Prefer ordinary `Effect.fn` generators over creating another language or interpreter.

### Architecture and engineering

- Prefer fewer concepts over fewer methods. Simplicity means ease of understanding.
- Before naming a new concept, give an example where confusing it with an existing one would change a result, cause an unexpected cost or lead someone to make the wrong decision.
- Use the same term in the SDK, docs and implementation. Prefer familiar TypeScript, Effect, SQL and application vocabulary. Qualify different representations of one concept, such as `Aggregate` and `AggregateNode`.
- Export a type when applications need to name it. Types that only help implement or infer a public signature belong inside the package.
- Keep one way to accomplish each operation unless multiple ways represent genuine product features.
- Keep physical representations, serialization and backend-specific machinery below the SDK.
- Separate execution retry, transport retry and delivery retry.
- Support arbitrary worker environments, particularly outbound-only customer workers and push-based serverless workers.
- Prefer property-based tests, especially for ASTs, type inference, schema transformations and state machines.
- Periodically reconsider the architecture from first principles. Rapid iteration accumulates unnecessary abstractions.

For design precedents and source implementations, see [REFERENCES.md](REFERENCES.md).

# Package boundaries and filenames

- Keep a helper beside its caller. Use `src/internal/` for implementation code that needs its own file or serves several modules within the package. A service, class or `export` alone doesn't make a module public.
- Put contracts that consumers import directly in `src/`. Package exports map `./*` to `./src/*.ts` and block `./internal/*` and direct `index` imports. Add a matching `null` export for each nested `internal/` directory. Never import another package's internals by relative path.
- `@tractorbeam/pipelines` is the only package npm publishes. Its `publishConfig.exports` repeats the map for the compiled files in `lib/`, so change both together. Keep every other package `private`.
- Name connector packages `@tractorbeam/connect-<provider>`.
- Use PascalCase for named modules (`PipelineEngine.ts`, `LocalPipelineEngine.ts`) and their test subjects (`QuerySemantics.test.ts`, `LocalPipelineEngine.types.ts`). Use lower camel case under `src/internal/` (`sqlDatabase.ts`, `logicalCall.ts`), even when a file defines a class or service.
- Use lower camel case for test helpers and setup files (`generatedQueries.ts`, `setup.ts`). Keep `index.ts` for package exports.

# Engine implementations

- Make programs portable across supported engines. Expose the choices applications make and the results they can inspect. Keep plan representations, registration, scheduling policies and worker protocols private to the SDK. A local engine or a test that needs them belongs beside the implementation, not behind a public adapter contract.
- Resolve disagreements against [ENGINE.md](ENGINE.md). Test portable behavior through `PipelineEngine` in `packages/pipelines/test/conformance`. Keep storage and scheduling details in the implementation's own tests.
- Favor clarity in [LocalPipelineEngine](LOCAL_PIPELINE_ENGINE.md). SQLite provides local persistence. Choose the obvious way to get the right answer over a faster one.

# Tests

- Prefer `@effect/vitest` property tests for behavior. For schema, AST, parser and narrowing changes, generate the structures as well as the values. Keep compile-time fixtures for inference and rejected programs.
- While editing, run the affected test file. Narrow it by name when useful: `pnpm -C packages/pipelines test PipelineEngineProperties.test.ts -t 'nested calls share'`. Check that tests actually ran: Vitest can exit successfully with every test skipped.
- Run the relevant simulation when changing the behavior it covers. Leave extended fuzzing (`FUZZ=1`) to the nightly job unless the user asks for it.
- For shared changes, run `pnpm run ci` once the focused tests and affected packages' checks and lint pass. On failure, rerun the failing check first. Let GitHub run full CI for isolated changes.
- Run tests directly and wait on the command's process handle. Avoid tmux, sleeps and log polling for test runs.
