import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, beforeAll, expect, it } from "vitest";

// Installs the packed package the way a stranger would: the starter, copied out
// of the repository, with npm and the exact tarball a release publishes. Only
// the network is simulated.

const root = path.resolve(import.meta.dirname, "../..");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pipelines-package-"));
const app = path.join(scratch, "app");
const providerLog = path.join(scratch, "providers.log");

// A release tests the tarball it is about to publish. Otherwise, pack one.
const tarball = process.env.PIPELINES_TARBALL
  ? path.resolve(root, process.env.PIPELINES_TARBALL)
  : path.join(scratch, "pipelines.tgz");

const packed = (file: string) =>
  execFileSync("tar", ["-xzOf", tarball, `package/${file}`], { encoding: "utf8" });

function run(command: string, args: readonly string[], env: NodeJS.ProcessEnv = {}) {
  const { status, stdout, stderr } = spawnSync(command, args, {
    cwd: app,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });

  return { status, stdout, stderr };
}

// One run of the starter, with the number of requests it sent to each provider.
function lookup(name: string, env: NodeJS.ProcessEnv = {}) {
  fs.writeFileSync(providerLog, "");

  const result = run("npm", ["start", "--", name], {
    REDUCTO_API_KEY: "test",
    OPENAI_API_KEY: "test",
    NODE_OPTIONS: `--import=${path.join(import.meta.dirname, "providers.mjs")}`,
    PROVIDER_LOG: providerLog,
    ...env,
  });

  const requests = fs.readFileSync(providerLog, "utf8").split("\n");

  return {
    ...result,
    parses: requests.filter((host) => host === "platform.reducto.ai").length,
    extractions: requests.filter((host) => host === "api.openai.com").length,
  };
}

function forget() {
  for (const file of fs.readdirSync(app).filter((name) => name.startsWith("context.db"))) {
    fs.rmSync(path.join(app, file));
  }
}

beforeAll(() => {
  if (!process.env.PIPELINES_TARBALL) {
    const cwd = path.join(root, "packages/pipelines");
    execFileSync("pnpm", ["run", "build"], { cwd, stdio: "pipe" });
    execFileSync("pnpm", ["pack", "--out", tarball], { cwd, stdio: "pipe" });
  }

  fs.cpSync(path.join(root, "starters/context"), app, {
    recursive: true,
    filter: (file) => !/^(node_modules|\.env|.*\.db.*)$/.test(path.basename(file)),
  });

  // Replaces the starter's registry version with this tarball. npm fetches
  // everything else from the registry, as a reader's install would.
  const install = run("npm", ["install", "--no-audit", "--no-fund", tarball]);
  expect(install.stderr).not.toMatch(/ERR|EBADENGINE/);
  expect(install.status).toBe(0);
});

afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

it("packs compiled code, sources and notices, and nothing from the workspace", () => {
  const files = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((file) => file.replace("package/", ""));

  expect(files.filter((file) => !/^(lib|src)\//.test(file)).toSorted()).toStrictEqual([
    "LICENSE",
    "NOTICE",
    "README.md",
    "package.json",
  ]);

  const sources = files.filter((file) => file.startsWith("src/"));
  const compiled = files.filter((file) => /^lib\/.*(\.js|\.d\.ts)$/.test(file));

  // One module and one declaration for each source, and no stale build output.
  expect(compiled.toSorted()).toStrictEqual(
    sources
      .flatMap((file) =>
        [".js", ".d.ts"].map((ext) => file.replace("src/", "lib/").replace(/\.ts$/, ext)),
      )
      .toSorted(),
  );

  const { dependencies, peerDependencies, license } = JSON.parse(packed("package.json"));
  expect(license).toBe("Apache-2.0");
  expect(peerDependencies).toStrictEqual({ effect: "^4.2.1" });
  expect(Object.keys(dependencies)).toStrictEqual([
    "@effect/platform-node-shared",
    "@effect/sql-sqlite-node",
  ]);
  expect(JSON.stringify(dependencies)).not.toMatch(/workspace:|catalog:/);
});

it("resolves public modules from the install and blocks the rest", () => {
  const program = `
    const found = {};
    for (const path of ["", "/Query", "/LocalPipelineEngine", "/index", "/internal/query", "/internal/sqlite/query"]) {
      const name = "@tractorbeam/pipelines" + path;
      found[path] = await import(name).then(() => import.meta.resolve(name), (error) => error.code);
    }
    console.log(JSON.stringify(found));
  `;

  const { stdout, stderr } = run("node", ["--input-type=module", "--eval", program]);
  expect(stderr).toBe("");

  const lib = `file://${fs.realpathSync(app)}/node_modules/@tractorbeam/pipelines/lib`;

  expect(JSON.parse(stdout)).toStrictEqual({
    "": `${lib}/index.js`,
    "/Query": `${lib}/Query.js`,
    "/LocalPipelineEngine": `${lib}/LocalPipelineEngine.js`,
    "/index": "ERR_PACKAGE_PATH_NOT_EXPORTED",
    "/internal/query": "ERR_PACKAGE_PATH_NOT_EXPORTED",
    "/internal/sqlite/query": "ERR_PACKAGE_PATH_NOT_EXPORTED",
  });
});

it("infers a query's row type from the published declarations", () => {
  const fixture = path.join(app, "Inference.ts");
  fs.copyFileSync(path.join(import.meta.dirname, "fixtures/Inference.ts"), fixture);

  for (const mode of [
    ["--module", "nodenext"],
    ["--module", "preserve", "--moduleResolution", "bundler"],
  ]) {
    const { stdout } = run("npx", [
      ...["tsc", "--ignoreConfig", "--noEmit", "--strict", "--types", "node", ...mode],
      // Checks the package's declarations too.
      ...["--target", "es2024", "--lib", "es2024,esnext.disposable,dom", "--skipLibCheck", "false"],
      fixture,
    ]);

    expect(stdout).toBe("");
  }

  fs.rmSync(fixture);
  expect(run("npm", ["run", "check"])).toMatchObject({ status: 0 });
});

it("answers a second question in a new process without paying again", () => {
  forget();
  const first = lookup("Solar Turbines");
  expect(first).toMatchObject({ status: 0, stderr: expect.not.stringContaining("Incomplete") });

  // Two of the three pages have the same text. They share an extraction, and
  // each still appears as its own match.
  expect(first).toMatchObject({ parses: 3, extractions: 2 });
  expect(first.stdout).toContain("New extraction attempts: 2");
  expect(first.stdout).toContain("Pages mentioning Solar Turbines: 2");
  expect(first.stdout).toMatch(/Brand · \S+CM20250506-c118a-5d3cb#page=61\n/);
  expect(first.stdout).toMatch(/Brand · \S+CM20220311-3557f-0e839#page=1\n/);

  const second = lookup("Chevron");
  expect(second).toMatchObject({ status: 0, parses: 0, extractions: 0 });
  expect(second.stdout).toContain("New extraction attempts: 0");
  expect(second.stdout).toMatch(/Company · \S+CM20250506-c118a-5d3cb#page=9\n/);

  const absent = lookup("Komatsu");
  expect(absent).toMatchObject({ status: 0, parses: 0, extractions: 0 });
  expect(absent.stdout).toContain("Pages mentioning Komatsu: 0");
});

it("builds the README's second index from recorded answers", () => {
  forget();
  lookup("Chevron");

  // Make the reader's edits: the first block goes in Library.ts, the second in main.ts.
  const readme = fs.readFileSync(path.join(app, "README.md"), "utf8");
  const [index, print] = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map(([, code]) => code!);
  const library = path.join(app, "src/Library.ts");
  const main = path.join(app, "src/main.ts");

  const original = {
    library: fs.readFileSync(library, "utf8"),
    main: fs.readFileSync(main, "utf8"),
  };

  try {
    fs.appendFileSync(library, `\n${index}`);

    fs.writeFileSync(
      main,
      original.main
        .replace("lookup } from", "lookup, topics } from")
        .replace("yield* Console.table(entities);\n", (line) => `${line}${print}`),
    );

    expect(run("npm", ["run", "check"])).toMatchObject({ status: 0 });
    const edited = lookup("Chevron");
    expect(edited).toMatchObject({ status: 0, parses: 0, extractions: 0 });
    expect(edited.stdout).toMatch(/'energy'\s+│ 3 /);
    expect(edited.stdout).toMatch(/'agreements'\s+│ 1 /);
  } finally {
    fs.writeFileSync(library, original.library);
    fs.writeFileSync(main, original.main);
  }
});

it.each(["platform.reducto.ai", "api.openai.com"])(
  "reports a failure at %s instead of an empty result",
  (host) => {
    forget();
    const { status, stdout, stderr } = lookup("Chevron", { PROVIDER_FAIL: host });
    expect(status).toBe(1);
    expect(stderr).toContain("Incomplete index");
    expect(stdout).not.toContain("Pages mentioning");
  },
);

it("names the missing key before it creates a database", () => {
  forget();
  const { status, stderr, parses } = lookup("Chevron", { OPENAI_API_KEY: undefined });
  expect({ status, parses }).toStrictEqual({ status: 1, parses: 0 });
  expect(stderr).toMatch(/Set REDUCTO_API_KEY and OPENAI_API_KEY in \.env\..*OPENAI_API_KEY/s);
  expect(fs.existsSync(path.join(app, "context.db"))).toBe(false);
});

it("runs on Node 24", () => {
  forget();
  const npx = ["--yes", "--package=node@24", "node"];
  expect(run("npx", [...npx, "--version"]).stdout).toMatch(/^v24\./);

  const { status, stdout } = run("npx", [...npx, "src/main.ts", "Chevron"], {
    REDUCTO_API_KEY: "test",
    OPENAI_API_KEY: "test",
    NODE_OPTIONS: `--import=${path.join(import.meta.dirname, "providers.mjs")}`,
    PROVIDER_LOG: providerLog,
  });

  expect(status).toBe(0);
  expect(stdout).toContain("Pages mentioning Chevron: 1");
});
