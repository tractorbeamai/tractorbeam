# Contributing

## Set up

Use Node.js 26.15.1 and pnpm 12.28.0. The submodules under `.agents/references` are optional reading and nothing builds from them.

```sh
pnpm install
pnpm run ci
```

`pnpm run ci` runs every check that a pull request must pass. While you work, run one file, such as `pnpm -C packages/pipelines test QuerySemantics.test.ts`. [AGENTS.md](AGENTS.md) describes the design preferences, package boundaries and test conventions, for people as well as agents.

In the workspace, packages import each other's TypeScript sources, so there is nothing to build. npm installs compiled files instead, because Node doesn't run TypeScript under `node_modules`. [`Package.test.ts`](scripts/test/Package.test.ts) covers that difference: it packs the package, installs the tarball into a copy of the [context library starter](starters/context) and runs the starter against simulated providers.

To try an unreleased build in your own project, pack it and install the tarball:

```sh
pnpm -C packages/pipelines run build
pnpm -C packages/pipelines pack --out /tmp/pipelines.tgz
npm install /tmp/pipelines.tgz effect
```

## Write commits that make release notes

Release notes come from [conventional commits](https://www.conventionalcommits.org/en/v1.0.0/) that change `packages/pipelines`. `feat`, `fix` and `perf` commits appear under their own headings. Mark a breaking change with `!` and explain what a user must do in a `BREAKING CHANGE:` footer, on one line.

## Release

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
