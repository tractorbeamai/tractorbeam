import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { json } from "node:stream/consumers";
import { promisify } from "node:util";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { addRelease, parseCommit, render, section } from "../release/changelog.ts";
import { resolve } from "../release/version.ts";

const scripts = path.resolve(import.meta.dirname, "../release");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pipelines-release-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

// Runs a release step. `output` is what it appended to $GITHUB_OUTPUT.
async function run(
  cwd: string,
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = {},
) {
  const file = path.join(scratch, "github-output");
  fs.writeFileSync(file, "");

  const result = await promisify(execFile)(command, args, {
    cwd,
    env: { ...process.env, GITHUB_OUTPUT: file, ...env },
  })
    .then(({ stdout, stderr }) => ({ status: 0, stdout, stderr }))
    .catch(({ code, stdout, stderr }) => ({ status: code, stdout, stderr }));

  return { ...result, output: fs.readFileSync(file, "utf8") };
}

describe("version", () => {
  it.each([
    // The first release names its version. The next one doesn't have to.
    ["0.0.0", "0.1.0-beta.1", "0.1.0-beta.1"],
    ["0.1.0-beta.1", "beta", "0.1.0-beta.2"],
    ["0.1.0-beta.9", "beta", "0.1.0-beta.10"],
    ["0.1.0-beta.2", "beta.10", "0.1.0-beta.10"],
    ["0.1.0-alpha.7", "beta", "0.1.0-beta.1"],
    ["0.1.0-beta.10", "rc", "0.1.0-rc.1"],
    ["0.1.0-beta.10", "0.2.0-alpha.1", "0.2.0-alpha.1"],
    ["0.1.0-rc.2", "0.1.0", "0.1.0"],
    ["0.1.0-rc.2", "patch", "0.1.0"],
    ["0.1.0-rc.2", "minor", "0.1.0"],
    ["0.1.0-rc.2", "major", "1.0.0"],
    ["1.0.0-rc.2", "major", "1.0.0"],
    ["1.0.1-rc.2", "minor", "1.1.0"],
    ["1.2.3", "patch", "1.2.4"],
    ["1.2.3", "minor", "1.3.0"],
    ["1.2.3", "major", "2.0.0"],
  ])("%s with %s releases %s", (current, spec, version) => {
    expect(resolve(current, spec)).toStrictEqual({ version, preview: false });
  });

  it.each([
    ["0.0.0", "beta", "is stable"],
    ["1.2.3", "rc", "is stable"],
    ["0.1.0-beta.2", "0.1.0-beta.2", "not newer"],
    ["0.1.0-beta.10", "beta.9", "not newer"],
    ["0.1.0-rc.1", "beta", "not newer"],
    ["0.1.0", "0.1.0-rc.9", "not newer"],
    ["1.10.0", "1.9.0", "not newer"],
    ["workspace", "beta", "is not x.y.z"],
  ])("%s refuses %s because it %s", (current, spec, reason) => {
    expect(() => resolve(current, spec)).toThrow(reason);
  });

  it("publishes a named preview without moving the version", () => {
    const release = { version: "0.0.0-fix-replay", preview: true };
    expect(resolve("0.1.0-beta.2", "fix-replay")).toStrictEqual(release);
  });

  it.each([
    ...["v0.1.0", "v12", "0.1", "01.2.3", "1.2.3-beta", "1.2.3-beta.01", "1.2.3+build"],
    ...["Beta", "beta1", "beta-2", "patches", "latest", "x", "-rf", "a b"],
    ...["$(touch pwned)", "fix;id", "fix\nversion=9.9.9", "'"],
  ])("rejects %j", (spec) => {
    expect(() => resolve("0.1.0-beta.2", spec)).toThrow("Cannot release");
  });
});

describe("release notes", () => {
  it("groups what changed and leads with what breaks", () => {
    const messages = [
      "feat(query): add percentile",
      "refactor(engine): split storage",
      "feat(fn)!: require an output schema\n\nBREAKING CHANGE: Pass output to Fn.make.\n\nInternal-Link: https://example.com",
      "fix: keep null keys",
      "perf(view)!: drop the row cache",
      "Merge branch 'main'",
    ];

    const commits = messages.flatMap((message, i) =>
      parseCommit(`${i}`.repeat(40), message, ["Ada"]),
    );

    const link = (i: number) =>
      `· by **Ada** ([${`${i}`.repeat(7)}](https://github.com/tractorbeamai/tractorbeam/commit/${`${i}`.repeat(40)}))`;

    expect(render(commits)).toBe(`### 🚨 Breaking changes

- **fn**: Pass output to Fn.make. ${link(2)}
- **view**: drop the row cache ${link(4)}

### 🚀 Features

- **query**: add percentile ${link(0)}

### 🐞 Bug fixes

- keep null keys ${link(3)}`);
  });

  it("keeps migration instructions when bullets replace the title", () => {
    const notes = parseCommit(
      "abc1234",
      "feat(cli)!: rename run (#4)\n\n## Release notes\n\n- feat(cli): add plan\n\nBREAKING CHANGE: Use start\ninstead.\n\nSigned-off-by: Ada",
      ["Ada"],
    );

    const output = render(notes);
    const repo = "https://github.com/tractorbeamai/tractorbeam";
    const source = `· by **Ada** in [#4](${repo}/pull/4) ([abc1234](${repo}/commit/abc1234))`;
    expect(output).toContain(`Use start instead. ${source}`);
    expect(output).toContain(`add plan ${source}`);
    expect(output).not.toMatch(/rename run|Signed-off/);
  });

  it("falls back to the title for an unstructured list", () => {
    const notes = parseCommit(
      "abc1234",
      "fix(cli): keep keys (#5)\n\n## Release notes\n- See the docs",
      ["Ada"],
    );

    expect(render(notes)).toContain("keep keys · by **Ada** in [#5]");
  });

  it("puts each release first and records it once", () => {
    const one = addRelease("", "0.1.0-beta.1", "First.");
    const two = addRelease(one, "0.1.0-beta.10", "### Features\n\n- More");

    expect(two.match(/^#+ .*/gm)).toStrictEqual([
      "# Changelog",
      "## 0.1.0-beta.10",
      "### Features",
      "## 0.1.0-beta.1",
    ]);

    expect(addRelease(two, "0.1.0-beta.10", "Again")).toBe(two);
    expect(section(two, "0.1.0-beta.1")).toBe("First.");
    expect(section(two, "0.1.0-beta.10")).toBe("### Features\n\n- More");
    expect(section(two, "0.1.0")).toBeUndefined();
  });
});

describe("a release commit", () => {
  let origin: string;
  let checkout: string;
  let n = 0;

  const git = (cwd: string, ...args: readonly string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();

  function change(message: string, file = "packages/pipelines/src.ts") {
    fs.appendFileSync(path.join(checkout, file), `${message}\n`);
    git(checkout, "add", "--all");
    git(checkout, "commit", "--quiet", "--message", message);
    git(checkout, "push", "--quiet", "origin", "main");
  }

  const prepare = (spec: string) =>
    run(checkout, "node", [path.join(scripts, "prepare.ts")], { RELEASE_SPEC: spec });

  const commit = (version: string) =>
    run(checkout, path.join(scripts, "commit.sh"), [], { VERSION: version });

  const refs = () => git(origin, "for-each-ref", "--format=%(refname) %(objectname)");

  beforeEach(() => {
    n += 1;
    origin = path.join(scratch, `origin-${n}.git`);
    checkout = path.join(scratch, `checkout-${n}`);
    execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
    execFileSync("git", ["clone", "--quiet", origin, checkout], { stdio: "pipe" });
    // A developer's commit hooks can add co-authors to the fixture.
    git(checkout, "config", "core.hooksPath", ".git/hooks");
    git(checkout, "checkout", "--quiet", "-B", "main");
    fs.mkdirSync(path.join(checkout, "packages/pipelines"), { recursive: true });
    fs.mkdirSync(path.join(checkout, "packages/connect-github"));
    fs.mkdirSync(path.join(checkout, "examples/context"), { recursive: true });

    fs.writeFileSync(
      path.join(checkout, "examples/context/package.json"),
      JSON.stringify({ dependencies: { "@tractorbeam/pipelines": "0.0.0", effect: "4.2.1" } }),
    );

    fs.writeFileSync(path.join(checkout, "pnpm-lock.yaml"), "");

    for (const [dir, manifest] of [
      ["pipelines", { name: "@tractorbeam/pipelines", version: "0.0.0" }],
      ["connect-github", { name: "@tractorbeam/connect-github", version: "0.0.0", private: true }],
    ] as const) {
      const file = path.join(checkout, "packages", dir, "package.json");
      fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
    }

    change("feat: unreleased private codename");
  });

  it("pins copied examples to the tagged SDK and leaves previews out", async () => {
    expect(await prepare("0.1.0-beta.1")).toMatchObject({ status: 0 });
    expect(await commit("0.1.0-beta.1")).toMatchObject({ status: 0 });
    const file = "examples/context/package.json";
    const tagged = git(origin, "show", `v0.1.0-beta.1:${file}`);

    expect(JSON.parse(tagged).dependencies).toEqual({
      "@tractorbeam/pipelines": "0.1.0-beta.1",
      effect: "4.2.1",
    });

    expect(await prepare("fix-replay")).toMatchObject({ status: 0 });
    expect(fs.readFileSync(path.join(checkout, file), "utf8").trim()).toBe(tagged);
  });

  it("starts the public history, then describes only what follows", async () => {
    await prepare("0.1.0-beta.1");
    expect(await commit("0.1.0-beta.1")).toMatchObject({ status: 0 });

    const read = (file: string) => git(origin, "show", `main:${file}`);
    expect(JSON.parse(read("packages/pipelines/package.json")).version).toBe("0.1.0-beta.1");
    expect(JSON.parse(read("packages/connect-github/package.json")).version).toBe("0.0.0");
    expect(read("CHANGELOG.md")).toContain("The first public release.");
    expect(read("CHANGELOG.md")).not.toContain("codename");
    expect(git(origin, "log", "-1", "--format=%s", "main")).toBe("chore(release): 0.1.0-beta.1");

    expect(git(origin, "rev-parse", "v0.1.0-beta.1^{commit}")).toBe(
      git(origin, "rev-parse", "main"),
    );

    change(`feat(cli): assorted changes (#17)

## Release notes

- feat(cli/plan): Show the work required for
each query
- feat(cli/run): Report calls
- feat(cli/run): Preserve stdout
- fix: Retain keys

## Verification

- feat: ignore this

Co-authored-by: Ada <ada@example.com>
Co-authored-by: Test <test@example.com>
Co-authored-by: robot[bot] <robot@example.com>`);

    const sha = git(checkout, "rev-parse", "HEAD");
    change("feat(query): add percentile");
    change("feat(docs): describe percentile", "README.md");
    await prepare("");
    expect(await commit("0.1.0-beta.2")).toMatchObject({ status: 0 });

    const notes = section(read("CHANGELOG.md"), "0.1.0-beta.2");
    const repo = "https://github.com/tractorbeamai/tractorbeam";
    const source = `· by **Test**, **Ada** in [#17](${repo}/pull/17) ([${sha.slice(0, 7)}](${repo}/commit/${sha}))`;

    expect(notes).toContain(`### 🚀 Features

- **cli**:
  - **plan**:
    - Show the work required for each query ${source}
  - **run**:
    - Report calls ${source}
    - Preserve stdout ${source}
- **query**:
  - add percentile · by **Test**`);

    expect(notes).toContain(`### 🐞 Bug fixes\n\n- Retain keys ${source}`);
    expect(notes).not.toMatch(/assorted|ignore this|describe percentile|@example/);

    expect(notes).toContain(
      `[View changes on GitHub](${repo}/compare/v0.1.0-beta.1...v0.1.0-beta.2)`,
    );
  });

  it("reuses the tag when a rerun finds the release already pushed", async () => {
    const start = git(checkout, "rev-parse", "HEAD");
    await prepare("0.1.0-beta.1");
    const first = await commit("0.1.0-beta.1");
    const pushed = refs();

    // The rerun starts from the commit the workflow was dispatched on.
    git(checkout, "reset", "--quiet", "--hard", start);
    git(checkout, "tag", "--delete", "v0.1.0-beta.1");
    await prepare("0.1.0-beta.1");
    const second = await commit("0.1.0-beta.1");
    expect(first.output).toMatch(/^sha=\w{40}\n$/);
    expect(second.output).toBe(first.output);
    expect(refs()).toBe(pushed);

    // The same version with other contents is not the same release.
    git(checkout, "reset", "--quiet", "--hard", start);
    await prepare("0.1.0-beta.1");
    fs.appendFileSync(path.join(checkout, "CHANGELOG.md"), "Different\n");

    expect(await commit("0.1.0-beta.1")).toMatchObject({
      status: 1,
      stderr: expect.stringContaining("different contents"),
    });

    expect(refs()).toBe(pushed);
  });

  it("pushes neither the tag nor the commit when main has moved", async () => {
    await prepare("0.1.0-beta.1");
    const other = path.join(scratch, `other-${n}`);
    execFileSync("git", ["clone", "--quiet", origin, other], { stdio: "pipe" });
    git(other, "commit", "--quiet", "--allow-empty", "--message", "fix: land first");
    git(other, "push", "--quiet", "origin", "main");
    const before = refs();
    expect((await commit("0.1.0-beta.1")).status).not.toBe(0);
    expect(refs()).toBe(before);
  });

  it("refuses to run when a second package would be published", async () => {
    const file = path.join(checkout, "packages/connect-github/package.json");

    fs.writeFileSync(
      file,
      JSON.stringify({ name: "@tractorbeam/connect-github", version: "0.0.0" }),
    );

    const { status, stderr } = await prepare("0.1.0-beta.1");
    expect(status).toBe(1);
    expect(stderr).toContain("Expected to publish only @tractorbeam/pipelines");
  });

  it("creates one GitHub release from the changelog", async () => {
    await prepare("0.1.0-beta.1");
    const bin = path.join(checkout, "bin");
    const log = path.join(checkout, "gh.log");
    fs.mkdirSync(bin);

    // Stands in for gh: `view` succeeds once `create` has run.
    fs.writeFileSync(
      path.join(bin, "gh"),
      `#!/usr/bin/env bash
if [[ "$2" == view ]]; then [[ -f "${log}" ]]; exit; fi
{ echo "$*"; cat; } >> "${log}"
`,
      { mode: 0o755 },
    );

    const env = { VERSION: "0.1.0-beta.1", LATEST: "true", PATH: `${bin}:${process.env.PATH}` };
    const release = () => run(checkout, "node", [path.join(scripts, "github-release.ts")], env);
    expect(await release()).toMatchObject({ status: 0 });
    expect(await release()).toMatchObject({ status: 0 });

    const [args, ...notes] = fs.readFileSync(log, "utf8").split("\n");
    expect(args).toMatch(/^release create v0\.1\.0-beta\.1 --verify-tag .* --latest$/);
    expect(notes.join("\n")).toMatch(/^The first public release\./);
    expect(notes.join("\n")).not.toContain("codename");
  });
});

describe("publish", () => {
  // Enough of the npm registry for the real npm CLI to publish to and read.
  type Packument = {
    name: string;
    "dist-tags": Record<string, string>;
    versions: Record<string, { dist: { integrity: string } }>;
  };

  let packument: Packument | undefined;
  let writes = 0;
  let outage = false;
  let server: Server;
  let registry: string;

  beforeAll(async () => {
    server = createServer(async (request, response) => {
      const reply = (status: number, body: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };

      if (request.method === "PUT") {
        writes++;
      }

      if (outage) {
        reply(403, { error: "unavailable" });
      } else if (request.method === "PUT") {
        const body = (await json(request)) as Packument;

        packument = {
          name: body.name,
          // The registry points `latest` at the first version, whatever its tag.
          "dist-tags": {
            ...(packument?.["dist-tags"] ?? { latest: Object.keys(body.versions)[0]! }),
            ...body["dist-tags"],
          },
          versions: { ...packument?.versions, ...body.versions },
        };

        reply(201, { ok: true });
      } else if (packument) {
        reply(200, packument);
      } else {
        reply(404, { error: "not_found" });
      }
    });

    await new Promise<void>((done) => {
      server.listen(0, "127.0.0.1", done);
    });

    registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  afterAll(() => {
    server.close();
  });

  beforeEach(() => {
    packument = undefined;
    writes = 0;
    outage = false;
  });

  function pack(version: string, contents = "") {
    const dir = fs.mkdtempSync(path.join(scratch, "tarball-"));
    fs.mkdirSync(path.join(dir, "package"));
    const manifest = JSON.stringify({ name: "@tractorbeam/pipelines", version });
    fs.writeFileSync(path.join(dir, "package/package.json"), manifest);
    fs.writeFileSync(path.join(dir, "package/index.js"), contents);
    execFileSync("tar", ["-czf", "package.tgz", "package"], { cwd: dir });
    return path.join(dir, "package.tgz");
  }

  function publish(tarball: string) {
    const npmrc = path.join(scratch, "npmrc");
    const host = registry.replace("http:", "");

    // A developer's private registry must not receive release reads or writes.
    fs.writeFileSync(
      npmrc,
      `registry=http://127.0.0.1:1/\n@tractorbeam:registry=http://127.0.0.1:2/\n${host}:_authToken=test\nfetch-retries=0\n`,
    );

    return run(scratch, "node", [path.join(scripts, "publish.ts"), tarball, registry], {
      NPM_CONFIG_USERCONFIG: npmrc,
      NPM_CONFIG_CACHE: path.join(scratch, "npm-cache"),
    });
  }

  it("makes each beta the default install until a stable release takes over", async () => {
    for (const [version, latest] of [
      ["0.0.0", "0.0.0"],
      ["0.1.0-beta.1", "0.1.0-beta.1"],
      ["0.1.0-beta.2", "0.1.0-beta.2"],
      ["0.0.0-fix-replay", "0.1.0-beta.2"],
      ["0.1.0", "0.1.0"],
      ["0.2.0-beta.1", "0.1.0"],
      ["0.2.0", "0.2.0"],
    ] as const) {
      const result = await publish(pack(version));
      expect(result).toMatchObject({ status: 0 });
      expect(result.output).toBe(`latest=${version === latest}\n`);
      expect(packument?.["dist-tags"].latest).toBe(latest);
    }

    expect(packument?.["dist-tags"]).toStrictEqual({
      latest: "0.2.0",
      "fix-replay": "0.0.0-fix-replay",
      beta: "0.2.0-beta.1",
    });
  });

  it("accepts a rerun with the same tarball and rejects different contents", async () => {
    const tarball = pack("0.1.0-beta.1", "original");
    expect(await publish(tarball)).toMatchObject({ status: 0 });
    expect(writes).toBe(1);
    expect(await publish(tarball)).toMatchObject({ status: 0 });

    const conflict = await publish(pack("0.1.0-beta.1", "changed"));
    expect(conflict.status).toBe(1);
    expect(conflict.stderr).toContain("already on npm with different contents");
    expect(writes).toBe(1);
  });

  it("refuses a preview as the package's first version", async () => {
    const { status, stderr } = await publish(pack("0.0.0-fix-replay"));
    expect(status).toBe(1);
    expect(stderr).toContain("before a preview");
    expect(writes).toBe(0);
  });

  it("doesn't take a registry failure for an unpublished version", async () => {
    outage = true;
    const { status, stderr } = await publish(pack("0.1.0-beta.1"));
    expect(status).toBe(1);
    expect(stderr).toContain("npm view @tractorbeam/pipelines failed");
    expect(writes).toBe(0);
  });
});
