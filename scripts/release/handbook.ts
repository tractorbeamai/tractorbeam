import * as fs from "node:fs";
import * as path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const sdk = path.join(root, "packages/pipelines");

fs.rmSync(path.join(sdk, "docs"), { recursive: true, force: true });

for (const file of fs.globSync("docs/{*,concepts/*,reference/*}.md", {
  cwd: root,
  exclude: ["docs/AGENTS.md"],
})) {
  const destination = path.join(sdk, file);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const markdown = fs.readFileSync(path.join(root, file), "utf8");

  const linked = markdown.replace(/\]\((?:\.\.\/)+(examples\/[^)]+)\)/g, (_, target: string) => {
    const view = path.extname(target) ? "blob" : "tree";
    return `](https://github.com/tractorbeamai/tractorbeam/${view}/main/${target})`;
  });

  fs.writeFileSync(destination, linked);
}
