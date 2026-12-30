# Contributing

## Set up

Use Node.js 26.15.1 and pnpm 12.28.0. Start Docker before running the full suite. Testcontainers installs the packed CLI in a clean Node 24 container to check the oldest supported runtime.

```sh
pnpm install
pnpm run ci
```

`pnpm run ci` runs every check that a pull request must pass. While you work, run one file, such as `pnpm -C packages/pipelines test QuerySemantics.test.ts`. [AGENTS.md](AGENTS.md) describes the design preferences, package boundaries and test conventions, for people as well as agents.

Each [example](examples/README.md) pins the SDK version it installs from npm. The release workflow updates those pins in the same commit it tags for release. Named previews leave them alone. Inside this workspace, pnpm overrides that dependency with the local TypeScript sources. [`Package.test.ts`](scripts/test/Package.test.ts) copies the context and predictions examples out of the workspace, installs the SDK tarball in each project separately and runs both against simulated providers.

To try an unreleased build in your own project, pack it and install the tarball:

```sh
pnpm -C packages/pipelines run build
pnpm -C packages/pipelines pack --out /tmp/pipelines.tgz
npm install /tmp/pipelines.tgz effect
```

## Check what the SDK tests catch

Run `pnpm run mutate` from the repository root when you have time for a long run. Stryker changes one expression at a time and checks whether the SDK or engine tests fail. [`stryker.config.mjs`](stryker.config.mjs) also teaches it to change query operators, such as `Q.lt` to `Q.lte`. Every run generates the same property-test inputs, so you can compare scores. Neither `pnpm run ci` nor the nightly fuzz job runs Stryker.

Start with one file or a range of lines:

```sh
pnpm run mutate --mutate packages/pipelines/src/Inbox.ts
pnpm run mutate --mutate packages/pipelines/src/internal/execution/logicalCall.ts:20-29
```

Open `reports/mutation/mutation.html` to inspect survivors. Add a test when a change affects a result, cost or failure a caller can observe. A timeout alone doesn't show that an assertion caught the change.

The run skips mutations active only during module initialization, so build a resource policy inside the test that checks it. The CLI and placement tests run in separate processes, so they can't see the mutation active in Vitest. Regular CI covers those paths.

## Write commits that make release notes

For a single change, write a [conventional commit](https://www.conventionalcommits.org/en/v1.0.0/) title that tells a developer what they can do, such as `fix(cli/plan): Show zero required calls after a restart`. The release workflow reads commits that touch `packages/pipelines`. It groups `feat`, `fix` and `perf` by product area. Use `/` for a narrower scope, such as `cli/plan`.

When a squash merge would hide several changes, put a single list under `## Release notes` in the PR body. GitHub copies the body into the squash commit. Keep the section when merging. For example:

```md
## Release notes

- feat(cli): Read plans and query results with `--json`
- feat(cli/run): Write the execution report to stderr and keep application output on stdout
- feat(agents): Run `npx @tractorbeam/pipelines guide` before installing the SDK
```

Use one bullet per change with no blank lines between them. The list replaces the title. If the list is absent or a bullet doesn't follow the convention, the generator uses the title. It adds author names, PR and commit links, and a comparison with the previous tag.

Mark a breaking change with `!` before the colon and tell readers what to change. For a single migration, put `BREAKING CHANGE: Pass output to Fn.make.` in its own paragraph after the list. The footer takes precedence over the title and appears first. For several migrations, write separate `!` bullets instead.

## Release

### Set up npm once

The [GitHub stack](deploy/github/alchemy.run.ts) owns the `npm` environment. Only the `main` branch may deploy to it. From the repository root, use a GitHub account with permission to manage environments:

```sh
GITHUB_ACCESS_TOKEN="$(gh auth token)" pnpm -C deploy/github exec alchemy plan --stage main --detailed
GITHUB_ACCESS_TOKEN="$(gh auth token)" pnpm -C deploy/github exec alchemy deploy --stage main
```

Review the plan before deploying. Alchemy keeps state in `deploy/github/.alchemy/` and retains the environment if you remove the stack. On a fresh checkout, check GitHub's existing branch policies before adopting the environment with `--adopt`. The stack replaces any other branch or tag patterns with `main`.

[npm requires an existing package](https://docs.npmjs.com/cli/v11/commands/npm-trust/) before it can trust a workflow. Use npm 11.15 or later with an account that has 2FA enabled and can create packages in `@tractorbeam`.

From a clean `main` checkout at version `0.0.0`, build and inspect the bootstrap package. Run these steps in the same shell. The release workflow and `public_npm` both set the default and `@tractorbeam` registries because npm prefers a scoped registry over `--registry`.

```sh
public_npm() {
  npm "$@" --registry=https://registry.npmjs.org/ --@tractorbeam:registry=https://registry.npmjs.org/
}
public_npm whoami
pnpm -C packages/pipelines run build
pnpm -C packages/pipelines pack --out "$PWD/pipelines.tgz"
public_npm publish ./pipelines.tgz --access public --tag bootstrap --dry-run
```

Confirm the dry run says `Publishing to https://registry.npmjs.org/`. The next command makes `0.0.0` public. npm can point `latest` at the first version even with a separate tag.

```sh
public_npm publish ./pipelines.tgz --access public --tag bootstrap
```

Wait until `public_npm view @tractorbeam/pipelines@0.0.0 version` returns `0.0.0`, then register the publishing job and check its identity. Run `npm trust` directly because it accepts `--registry` but rejects the scoped flag in `public_npm`.

```sh
npm trust github @tractorbeam/pipelines --repo tractorbeamai/tractorbeam --file release.yml --env npm --allow-publish --registry=https://registry.npmjs.org/
npm trust list @tractorbeam/pipelines --registry=https://registry.npmjs.org/
```

The workflow uses [short-lived credentials](https://docs.npmjs.com/trusted-publishers/). Don't add an npm token to GitHub. Use **`0.1.0-beta.1`** for the first workflow run. Verify `public_npm view @tractorbeam/pipelines dist-tags` shows that version as `latest` before sharing the install command.

### Choose a version

A maintainer runs the [Release workflow](.github/workflows/release.yml) on `main` and chooses a version:

| Version                     | What it releases from `0.1.0-beta.2`                   |
| --------------------------- | ------------------------------------------------------ |
| `beta`                      | `0.1.0-beta.3`                                         |
| `beta.7`                    | `0.1.0-beta.7`                                         |
| `rc`                        | `0.1.0-rc.1`                                           |
| `patch`, `minor` or `major` | `0.1.0`, `0.1.0` or `1.0.0`                            |
| `0.2.0-beta.1`              | Exactly that version                                   |
| `fix-replay`                | `0.0.0-fix-replay`, a preview that you install by name |

The version in `packages/pipelines/package.json` decides what comes next, and each release must be newer. The workflow tests a tarball, commits `chore(release): <version>` with its tag, publishes that same tarball and creates the GitHub release.

`npm install @tractorbeam/pipelines` installs the newest beta until the first stable release. After that, prereleases go to the `alpha`, `beta` or `rc` tag. A preview never becomes the default.

If a job fails, choose **Re-run failed jobs**. Work that already finished is recognized and kept. If `main` moved before the release commit was pushed, nothing was published, so start a new run.
