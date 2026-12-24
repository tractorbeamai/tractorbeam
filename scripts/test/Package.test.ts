import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { GenericContainer } from "testcontainers";
import { afterAll, beforeAll, expect, it } from "vitest";

// Install each PDF example outside the repository with the exact tarball a
// release publishes. Only the provider requests are simulated.

const root = path.resolve(import.meta.dirname, "../..");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pipelines-package-"));
const examples = path.join(scratch, "examples");
const app = path.join(examples, "context");
const providerLog = path.join(scratch, "providers.log");

// A release tests the tarball it is about to publish. Otherwise, pack one.
const tarball = process.env.PIPELINES_TARBALL
  ? path.resolve(root, process.env.PIPELINES_TARBALL)
  : path.join(scratch, "pipelines.tgz");

const packed = (file: string) =>
  execFileSync("tar", ["-xzOf", tarball, `package/${file}`], { encoding: "utf8" });

function run(command: string, args: readonly string[], env: NodeJS.ProcessEnv = {}, cwd = app) {
  const { status, stdout, stderr } = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });

  return { status, stdout, stderr };
}

// Count the requests each run sent to each provider.
function command(args: string[], env: NodeJS.ProcessEnv = {}, cwd = app) {
  fs.writeFileSync(providerLog, "");

  const result = run(
    "npx",
    ["tractorbeam", ...args],
    {
      REDUCTO_API_KEY: "test",
      OPENAI_API_KEY: "test",
      NODE_OPTIONS: `--import=${path.join(import.meta.dirname, "providers.mjs")}`,
      PROVIDER_LOG: providerLog,
      ...env,
    },
    cwd,
  );

  const requests = fs.readFileSync(providerLog, "utf8").split("\n");

  return {
    ...result,
    parses: requests.filter((host) => host === "platform.reducto.ai").length,
    extractions: requests.filter((host) => host === "api.openai.com").length,
  };
}

function lookup(name: string, env: NodeJS.ProcessEnv = {}) {
  return command(["run", name], env);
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

  for (const name of ["context", "predictions"]) {
    const cwd = path.join(examples, name);
    const source = path.join(root, "examples", name);
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });

    for (const file of fs.globSync("{README.md,package.json,tsconfig.json,*.ts,src/*.ts}", {
      cwd: source,
    })) {
      fs.copyFileSync(path.join(source, file), path.join(cwd, file));
    }

    const install = run(
      "npm",
      ["install", "--no-save", "--no-audit", "--no-fund", tarball],
      {},
      cwd,
    );

    expect(install.stderr).not.toMatch(/ERR|EBADENGINE/);
    expect(install.status, install.stderr).toBe(0);
  }
});

afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

it("packs the SDK and its matching guides without local project state", () => {
  const files = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((file) => file.replace("package/", ""));

  expect(files.filter((file) => !/^(lib|src|docs)\//.test(file)).toSorted()).toStrictEqual([
    "LICENSE",
    "NOTICE",
    "README.md",
    "package.json",
    "skills/building-pipelines/SKILL.md",
  ]);

  const handbook = files.filter((file) => file.startsWith("docs/"));
  expect(handbook).toContain("docs/testing.md");

  expect(handbook.filter((file) => !file.endsWith(".md") || file.endsWith("AGENTS.md"))).toEqual(
    [],
  );

  expect(packed("docs/reference/engines.md")).toContain(
    "https://github.com/tractorbeamai/tractorbeam/blob/main/examples/context/tractorbeam.run.ts",
  );

  const sources = files.filter((file) => file.startsWith("src/"));
  const compiled = files.filter((file) => file.startsWith("lib/") && !file.endsWith(".map"));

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

  expect(Object.keys(dependencies)).toStrictEqual(["@effect/platform-node-shared"]);

  expect(JSON.stringify(dependencies)).not.toMatch(/workspace:|catalog:/);
});

it("keeps each repository example independently installable", () => {
  for (const file of fs.globSync("examples/*/package.json", { cwd: root })) {
    const manifest = fs.readFileSync(path.join(root, file), "utf8");
    expect(manifest, file).not.toMatch(/workspace:|catalog:|file:|link:/);
    expect(JSON.parse(manifest).scripts.dev, file).toBeTruthy();

    expect(fs.existsSync(path.join(root, path.dirname(file), "tsconfig.json")), file).toBe(true);
  }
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

it("keeps the command's dependencies out of worker imports", () => {
  const program = `
    import { registerHooks } from "node:module";
    const loaded = [];
    registerHooks({
      load(url, context, next) {
        loaded.push(url);
        return next(url, context);
      },
    });
    await import("@tractorbeam/pipelines");
    console.log(JSON.stringify(loaded));
  `;

  const { stdout } = run("node", ["--input-type=module", "--eval", program]);
  const loaded: string[] = JSON.parse(stdout);
  expect(loaded.some((url) => url.endsWith("/pipelines/lib/Worker.js"))).toBe(true);

  expect(
    loaded.filter((url) => /platform-node|effect\/dist\/cli\/|internal\/cli\.js/.test(url)),
  ).toEqual([]);
});

it("starts nothing when another module imports the entry point", () => {
  forget();

  const program = `
    import program from "./tractorbeam.run.ts";
    import * as Effect from "effect/Effect";
    console.log(Effect.isEffect(program));
  `;

  // Without keys, building either provider would fail.
  const result = run("node", ["--input-type=module", "--eval", program]);
  expect(result).toStrictEqual({ status: 0, stdout: "true\n", stderr: "" });
  expect(fs.existsSync(path.join(app, "context.db"))).toBe(false);
});

it("infers a query's row type from the published declarations", () => {
  const fixture = path.join(app, "Inference.ts");
  fs.copyFileSync(path.join(import.meta.dirname, "fixtures/Inference.ts"), fixture);

  for (const mode of [
    ["--module", "nodenext"],
    ["--module", "preserve", "--moduleResolution", "bundler"],
  ]) {
    const result = run("npx", [
      ...["tsc", "--ignoreConfig", "--noEmit", "--strict", "--types", "node", ...mode],
      // Checks the package's declarations too.
      ...["--target", "es2024", "--lib", "es2024,esnext.disposable,dom", "--skipLibCheck", "false"],
      fixture,
    ]);

    expect(result).toMatchObject({ status: 0, stdout: "" });
  }

  fs.rmSync(fixture);
  expect(run("npm", ["run", "check"])).toMatchObject({ status: 0 });
});

it("scores only matching results and only pays for the new report", () => {
  const cwd = path.join(examples, "predictions");
  const predict = (...args: string[]) => command(args, {}, cwd);
  const first = predict("run");
  expect(first).toMatchObject({ status: 0, parses: 1, extractions: 1 });
  expect(first.stdout.match(/Unresolved/g)).toHaveLength(3);

  const entry = path.join(cwd, "tractorbeam.run.ts");
  const original = fs.readFileSync(entry, "utf8");

  try {
    fs.writeFileSync(entry, original.replace("// { company:", "{ company:"));
    expect(predict("run", "stage")).toMatchObject({ status: 0, parses: 0, extractions: 0 });
    const plan = predict("plan", "scorecard");
    expect(plan).toMatchObject({ status: 0, parses: 0, extractions: 0 });
    expect(plan.stdout).toMatch(/'ReadPage'\s+│ 1\s+│ 0\s+│ 0\s+│ 1 /);
    const second = predict("run");
    expect(second).toMatchObject({ status: 0, parses: 1, extractions: 1 });
    expect(second.stdout).toMatch(/Total sales and revenues.*Missed/);
    expect(second.stdout).toMatch(/Construction Industries.*Met/);
    expect(second.stdout).toMatch(/Resource Industries.*Unresolved/);

    const lookup = predict("query", "evidence", "--metric", "Construction Industries");
    expect(lookup).toMatchObject({ status: 0, parses: 0, extractions: 0 });
    expect(lookup.stdout).toContain("forecastPage: 32");
    expect(lookup.stdout).toContain("resultPage: 31");
    expect(lookup.stdout).not.toContain("Resource Industries");
  } finally {
    fs.writeFileSync(entry, original);
  }
});

it("answers a second question in a new process without paying again", () => {
  forget();
  const first = lookup("Solar Turbines");

  // Two of the three pages have the same text. They share an extraction, and
  // each still appears as its own match.
  expect(first).toMatchObject({ status: 0, parses: 3, extractions: 2 });
  expect(first.stderr).toContain("Physical calls started: 5");
  expect(first.stdout).toContain("Pages mentioning Solar Turbines: 2");
  expect(first.stdout).toMatch(/Brand · \S+CM20250506-c118a-5d3cb#page=61\n/);
  expect(first.stdout).toMatch(/Brand · \S+CM20220311-3557f-0e839#page=1\n/);

  const second = lookup("Chevron");
  expect(second).toMatchObject({ status: 0, parses: 0, extractions: 0 });
  expect(second.stderr).toContain("Physical calls started: 0");
  expect(second.stdout).toMatch(/Company · \S+CM20250506-c118a-5d3cb#page=9\n/);

  const absent = lookup("Komatsu");
  expect(absent).toMatchObject({ status: 0, parses: 0, extractions: 0 });
  expect(absent.stdout).toContain("Pages mentioning Komatsu: 0");
});

it("plans and inspects without credentials and runs just the named query", () => {
  forget();
  const noKeys = { OPENAI_API_KEY: undefined, REDUCTO_API_KEY: undefined };
  const args = ["lookup", "--name", "Solar Turbines"];
  const listed = command(["query"], noKeys);
  expect(listed).toMatchObject({ status: 0, parses: 0, extractions: 0 });
  expect(listed.stdout).toContain("directory, lookup");
  expect(fs.existsSync(path.join(app, "context.db"))).toBe(false);
  const empty = command(["plan"], noKeys);
  expect(empty).toMatchObject({ status: 0, parses: 0, extractions: 0 });
  expect(empty.stdout).toContain("No functions executed");
  expect(command(["query", "lookup"]).status).toBe(1);
  expect(command(["plan", "missing"]).status).toBe(1);
  expect(lookup("Chevron").status).toBe(0);
  const planned = command(["plan", ...args], noKeys);
  expect(planned).toMatchObject({ status: 0, parses: 0, extractions: 0 });
  expect(planned.stdout).toMatch(/'Extract'\s+│ 2\s+│ 0\s+│ 0\s+│ 0 /);
  const history = command(["inspect"], noKeys);
  expect(history).toMatchObject({ status: 0, parses: 0, extractions: 0 });
  expect(history.stdout).toContain("ReadPage");
  const result = command(["query", ...args]);
  expect(result).toMatchObject({ status: 0, parses: 0, extractions: 0 });
  expect(result.stdout).toContain("page: 61");
  expect(result.stdout).not.toContain("Pages mentioning");

  const library = path.join(app, "src/Library.ts");
  const original = fs.readFileSync(library, "utf8");

  try {
    fs.writeFileSync(library, original.replace("one sentence", "two sentences"));
    const edited = command(["plan"], noKeys);
    expect(edited).toMatchObject({ status: 0, parses: 0, extractions: 0 });
    expect(edited.stdout).toMatch(/'ReadPage'\s+│ 3\s+│ 0\s+│ 0\s+│ 0 /);
    expect(edited.stdout).toMatch(/'Extract'\s+│ 0\s+│ 0\s+│ 0\s+│ 2 /);
    const preview = command(["plan", "--json"], noKeys);
    expect(preview).toMatchObject({ status: 0, parses: 0, extractions: 0 });
    expect(JSON.parse(preview.stdout)).toMatchObject({ downstreamInputsMayChange: true });
  } finally {
    fs.writeFileSync(library, original);
  }
});

it("prints the installed guide without an entry program", () => {
  const result = run(
    "npx",
    ["--offline", "@tractorbeam/pipelines", "guide"],
    {},
    fs.mkdtempSync(path.join(app, "empty-")),
  );

  expect(result).toMatchObject({ status: 0, stdout: packed("skills/building-pipelines/SKILL.md") });
});

it("separates JSON verification reports from program output", () => {
  forget();

  const read = (...args: string[]) => {
    const result = command(args);
    expect(result).toMatchObject({ status: 0, parses: 0, extractions: 0 });
    return JSON.parse(result.stdout);
  };

  expect(read("query", "--json")).toEqual({ queries: ["directory", "lookup"] });

  expect(read("plan", "--json")).toMatchObject({
    pipeline: "Library",
    includesFutureInserts: false,
    downstreamInputsMayChange: false,
  });

  expect(command(["query", "lookup", "--json"]).status).toBe(1);

  const result = command(["run", "--json", "Chevron"]);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Pages mentioning Chevron: 1");

  expect(JSON.parse(result.stderr)).toMatchObject({
    success: true,
    report: { physicalCallsStarted: 5, successReplies: 5, failureReplies: 0 },
  });

  const inspection = read("inspect", "--json");

  expect(inspection.consumption).toContainEqual({
    resource: "OpenAI",
    field: "inputTokens",
    reports: 2,
    measured: 2,
    total: 2,
  });

  expect(inspection.consumption).toContainEqual({
    resource: "OpenAI",
    field: "cacheReadTokens",
    reports: 2,
    measured: 2,
    total: 0,
  });

  expect(inspection.functions).toContainEqual(
    expect.objectContaining({ name: "ReadPage", succeeded: 3, attempts: 3, retries: 0 }),
  );

  const args = ["lookup", "--name", "Solar Turbines"];

  expect(read("plan", "--json", ...args).functions).toContainEqual(
    expect.objectContaining({ name: "Extract", answered: 2, required: 0 }),
  );

  const query = read("query", ...args, "--json");
  expect(query.rows).toHaveLength(2);
  expect(query.rows).toContainEqual(expect.objectContaining({ page: 61 }));
  expect(query.report.physicalCallsStarted).toBe(0);
});

it("builds the README's second index from recorded answers", () => {
  forget();
  lookup("Chevron");

  // Make the reader's edits: the first block goes in Library.ts, the second in tractorbeam.run.ts.
  const readme = fs.readFileSync(path.join(app, "README.md"), "utf8");
  const [index, print] = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map(([, code]) => code!);
  const library = path.join(app, "src/Library.ts");
  const entry = path.join(app, "tractorbeam.run.ts");

  const original = {
    library: fs.readFileSync(library, "utf8"),
    entry: fs.readFileSync(entry, "utf8"),
  };

  try {
    fs.appendFileSync(library, `\n${index}`);

    fs.writeFileSync(
      entry,
      original.entry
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
    fs.writeFileSync(entry, original.entry);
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
  expect(stderr).toContain("OPENAI_API_KEY");
  expect(fs.existsSync(path.join(app, "context.db"))).toBe(false);
});

it("runs the entry point's default export", () => {
  const cwd = fs.mkdtempSync(path.join(app, "entry-"));
  const file = path.join(cwd, "tractorbeam.run.ts");
  const start = (...args: string[]) => run("npx", ["tractorbeam", "run", ...args], {}, cwd);

  expect(start()).toMatchObject({
    status: 1,
    stderr: expect.stringContaining(`No ${path.basename(file)} in`),
  });

  fs.writeFileSync(file, "export default 1;");

  expect(start()).toMatchObject({
    status: 1,
    stderr: expect.stringContaining("must export an Effect"),
  });

  fs.writeFileSync(
    file,
    `import * as Effect from "effect/Effect";
     const [name, code] = process.argv.slice(2);
     export default code
       ? Effect.fail(new Error("refused " + name))
       : Effect.sync(() => ({ name, key: process.env.FROM_FILE, shell: process.env.HOME }));`,
  );

  fs.writeFileSync(path.join(cwd, ".env"), "FROM_FILE=file\nHOME=file\n");

  expect(start("Ada")).toStrictEqual({
    status: 0,
    stdout: `{ name: 'Ada', key: 'file', shell: '${process.env.HOME}' }\n`,
    stderr: "",
  });

  expect(start("Ada", "1")).toMatchObject({
    status: 1,
    stdout: "",
    stderr: expect.stringContaining("refused Ada"),
  });

  const failed = start("--json", "Ada", "1");

  expect(failed).toMatchObject({
    status: 1,
    stdout: "",
    stderr: expect.stringContaining("refused Ada"),
  });

  expect(JSON.parse(failed.stderr.split("\n")[0]!)).toMatchObject({ success: false });
});

it("installs and runs the published CLI on Node 24", async () => {
  const source = path.join(root, "examples/context");

  const node = await new GenericContainer("node:24-bookworm-slim")
    .withWorkingDir("/context")
    .withCopyFilesToContainer([
      { source: tarball, target: "/pipelines.tgz" },
      { source: path.join(source, "package.json"), target: "/context/package.json" },
      { source: path.join(source, "tractorbeam.run.ts"), target: "/context/tractorbeam.run.ts" },
      { source: path.join(import.meta.dirname, "providers.mjs"), target: "/providers.mjs" },
    ])
    .withCopyDirectoriesToContainer([{ source: path.join(source, "src"), target: "/context/src" }])
    .withCommand(["sleep", "infinity"])
    .start();

  try {
    const install = await node.exec([
      "npm",
      "install",
      "--omit=dev",
      "--no-audit",
      "--no-fund",
      "/pipelines.tgz",
    ]);

    expect(install.exitCode, install.output).toBe(0);

    const result = await node.exec(["node_modules/.bin/tractorbeam", "run", "Chevron"], {
      env: {
        REDUCTO_API_KEY: "test",
        OPENAI_API_KEY: "test",
        NODE_OPTIONS: "--import=/providers.mjs",
        PROVIDER_LOG: "/providers.log",
      },
    });

    expect(result.exitCode, result.output).toBe(0);
    expect(result.stdout).toContain("Pages mentioning Chevron: 1");
  } finally {
    await node.stop();
  }
});
