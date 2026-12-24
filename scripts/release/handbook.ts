import * as fs from "node:fs";
import * as path from "node:path";

// Keep relative links intact. Starter directories can contain credentials and
// customer databases, so copy only the source files and instructions.
const root = path.resolve(import.meta.dirname, "../..");

const patterns = [
  "docs/{*,concepts/*,reference/*}.md",
  "examples/*/src/*.ts",
  "examples/cloudflare-*/README.md",
  "starters/{context,predictions}/README.md",
  "starters/{context,predictions,shared}/*.ts",
  "starters/context/src/Library.ts",
];

for (const file of fs.globSync(patterns, { cwd: root, exclude: ["docs/AGENTS.md"] })) {
  const destination = path.join(root, "packages/pipelines/lib/handbook", file);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(path.join(root, file), destination);
}
