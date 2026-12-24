import * as fs from "node:fs";
import * as path from "node:path";

// Keep relative links intact. Copy only example inputs, never credentials or databases.
const root = path.resolve(import.meta.dirname, "../..");
const sdk = path.join(root, "packages/pipelines");

const patterns = [
  "docs/{*,concepts/*,reference/*}.md",
  "examples/*/src/*.ts",
  "examples/README.md",
  "examples/*/{README.md,package.json,tsconfig.json,*.ts}",
  "examples/product-reviews/sample/{City,Trail}.txt",
];

for (const directory of ["docs", "examples"]) {
  fs.rmSync(path.join(sdk, directory), { recursive: true, force: true });
}

for (const file of fs.globSync(patterns, { cwd: root, exclude: ["docs/AGENTS.md"] })) {
  const destination = path.join(sdk, file);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(path.join(root, file), destination);
}
