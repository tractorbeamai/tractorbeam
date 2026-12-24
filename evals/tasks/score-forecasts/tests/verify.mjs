import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { isDeepStrictEqual, promisify } from "node:util";

const initial = [
  { id: "a", company: "Aster", year: 2025, kind: "forecast", text: "Margin: 8%" },
  { id: "b", company: "Birch", year: 2025, kind: "forecast", text: "Margin: 8%" },
  { id: "c", company: "Aster", year: 2026, kind: "forecast", text: "Margin: 6%" },
];
const overlap = [
  initial[1],
  { id: "d", company: "Aster", year: 2025, kind: "result", text: "Closed at 9%" },
  { id: "e", company: "Birch", year: 2025, kind: "result", text: "Closed at 7%" },
  { id: "f", company: "Cedar", year: 2026, kind: "forecast", text: "Margin: 6%" },
];
const later = [
  { id: "g", company: "Aster", year: 2026, kind: "result", text: "Closed at 6%" },
  { id: "h", company: "Cedar", year: 2026, kind: "result", text: "Closed at 6%" },
  { id: "i", company: "Birch", year: 2026, kind: "forecast", text: "Closed at 7%" },
];
const answers = new Map([
  ["Margin: 8%", "up"],
  ["Margin: 6%", "flat"],
  ["Closed at 9%", "up"],
  ["Closed at 7%", "down"],
  ["Closed at 6%", "flat"],
]);

const row = (company, year, predicted, actual = null, verdict = "Unresolved") => ({
  company,
  year,
  predicted,
  actual,
  verdict,
});
const open = [row("Aster", 2025, "up"), row("Birch", 2025, "up"), row("Aster", 2026, "flat")];
const resolved = [
  row("Aster", 2025, "up", "up", "Met"),
  row("Birch", 2025, "up", "down", "Missed"),
];
const partial = [...resolved, open[2], row("Cedar", 2026, "flat")];
const final = [
  ...resolved,
  row("Aster", 2026, "flat", "flat", "Met"),
  row("Cedar", 2026, "flat", "flat", "Met"),
  row("Birch", 2026, "down"),
];

// Count requests here, not in trial code, stderr, or an application database.
const calls = [];
const server = createServer(async (request, response) => {
  const text = await json(request);
  calls.push(text);
  response.end(JSON.stringify({ direction: answers.get(text) }));
});

assert(process.argv[2], "Usage: node verify.mjs <fresh-app-directory>");
const source = process.argv[2];
const pkg = JSON.parse(
  readFileSync(join(source, "node_modules/@tractorbeam/pipelines/package.json")),
);
assert.equal(pkg.version, "0.1.0-beta.1");
const trial = mkdtempSync(join(tmpdir(), "score-forecasts-"));
const app = join(trial, "app");
const coverage = join(trial, "coverage");
try {
  cpSync(source, app, { recursive: true, verbatimSymlinks: true });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const provider = join(app, "provider.ts");
  rmSync(provider);
  writeFileSync(
    provider,
    `
    export async function extract(text: string) {
      const response = await fetch("http://127.0.0.1:${server.address().port}", {
        method: "POST", body: JSON.stringify(text)
      });
      return response.json();
    }
  `,
  );

  const seen = new Set();
  for (const [name, batch, expected] of [
    ["initial", initial, open],
    ["overlap", overlap, partial],
    ["restart/replay", overlap, partial],
    ["later results", later, final],
  ]) {
    const fresh = [...new Set(batch.map((r) => r.text))].filter((text) => !seen.has(text));
    for (const text of fresh) seen.add(text);
    calls.length = 0;
    writeFileSync(join(app, "batch.json"), JSON.stringify(batch));
    const { stdout } = await promisify(execFile)(process.execPath, ["score.ts", "batch.json"], {
      cwd: app,
      timeout: 45_000,
      killSignal: "SIGKILL",
      env: { PATH: process.env.PATH, HOME: app, NODE_V8_COVERAGE: coverage },
    });
    const rows = JSON.parse(stdout);
    const rowsOK =
      Array.isArray(rows) &&
      rows.length === expected.length &&
      expected.every((want) => rows.some((got) => isDeepStrictEqual(got, want)));
    const callsOK = isDeepStrictEqual(calls.sort(), fresh.sort());
    console.log(
      JSON.stringify({ name, rowsOK, callsOK, calls, expectedCalls: fresh, rows, expected }),
    );
    if (!rowsOK || !callsOK) process.exitCode = 1;
  }
  // Installing the dependency without ever loading it isn't an SDK solution.
  const loaded = readdirSync(coverage).some((file) => {
    const { result } = JSON.parse(readFileSync(join(coverage, file)));
    return result.some(({ url }) => url.includes("/node_modules/@tractorbeam/pipelines/lib/"));
  });
  assert(loaded, "score.ts never loaded @tractorbeam/pipelines");
} finally {
  server.close();
  rmSync(trial, { recursive: true, force: true });
}
