// Stamps the version named by RELEASE_SPEC into the publishable package and
// adds its notes to CHANGELOG.md. The manifest is the source of truth: npm and
// git tags don't decide the next version. Appends `version` and `preview` to
// $GITHUB_OUTPUT.
import * as fs from "node:fs";
import * as path from "node:path";

import { addRelease, releaseNotes } from "./changelog.ts";
import { resolve } from "./version.ts";

const root = process.cwd();
const packages = path.join(root, "packages");

const publishable = fs
  .readdirSync(packages)
  .map((name) => path.join(packages, name, "package.json"))
  .filter((file) => fs.existsSync(file))
  .map((file) => ({ file, manifest: JSON.parse(fs.readFileSync(file, "utf8")) }))
  .filter(({ manifest }) => manifest.private !== true);

const [target] = publishable;

if (publishable.length !== 1 || target?.manifest.name !== "@tractorbeam/pipelines") {
  const names = publishable.map(({ manifest }) => manifest.name).join(", ");
  throw new Error(`Expected to publish only @tractorbeam/pipelines, found: ${names || "nothing"}`);
}

const spec = process.env.RELEASE_SPEC?.trim() || "beta";
const { version, preview } = resolve(target.manifest.version, spec);

const text = fs.readFileSync(target.file, "utf8");
const stamped = text.replace(`"version": "${target.manifest.version}"`, `"version": "${version}"`);
fs.writeFileSync(target.file, stamped);

if (!preview) {
  for (const example of fs.globSync("examples/*/package.json")) {
    const manifest = JSON.parse(fs.readFileSync(example, "utf8"));
    manifest.dependencies["@tractorbeam/pipelines"] = version;
    fs.writeFileSync(example, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  const file = path.join(root, "CHANGELOG.md");
  const changelog = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  fs.writeFileSync(file, addRelease(changelog, version, releaseNotes(root, version)));
}

console.log(`Releasing ${version}, from ${target.manifest.version}`);

if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\npreview=${preview}\n`);
}
