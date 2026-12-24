// Publishes a tarball with the npm CLI, which authenticates through the job's
// OIDC identity. Uses only Node's standard library, so the job that can publish
// installs nothing. Appends `latest` to $GITHUB_OUTPUT.
//
// Usage: node scripts/release/publish.ts <tarball> <registry>
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { isPrerelease } from "./version.ts";

const [file, registry] = process.argv.slice(2);

if (!file || !registry) {
  throw new Error("Usage: node scripts/release/publish.ts <tarball> <registry>");
}

// npm prefers a scope's registry in .npmrc even over an explicit --registry.
const destination = [`--registry=${registry}`, `--@tractorbeam:registry=${registry}`];
const tarball = path.resolve(file);

const { name, version } = JSON.parse(
  execFileSync("tar", ["-xzOf", tarball, "package/package.json"], { encoding: "utf8" }),
);

/** A field of the registry's record, or undefined if npm has no such package or version. */
function view(spec: string, field: string): unknown {
  // Without --prefer-online npm may answer from its cache.
  const args = ["view", spec, field, "--json", "--prefer-online", ...destination];
  const { status, stdout, stderr } = spawnSync("npm", args, { encoding: "utf8" });

  if (status === 0) {
    return stdout.trim() ? JSON.parse(stdout) : undefined;
  }

  // Any other failure says nothing about what is published.
  if (/\bE404\b/.test(`${stdout}${stderr}`)) {
    return undefined;
  }

  throw new Error(`npm view ${spec} failed: ${stderr}`);
}

// An unqualified install follows `latest`. A preview never moves it, and after
// the first stable release no prerelease does.
function distTag(latest: unknown): string {
  const [, preview] = /^0\.0\.0-(.+)$/.exec(version) ?? [];

  if (preview) {
    // npm points `latest` at a package's first version, whatever its tag.
    if (latest === undefined) {
      throw new Error(`Publish a release of ${name} before a preview`);
    }

    return preview;
  }

  // The manual 0.0.0 publish establishes npm trust before the first beta.
  const stable = typeof latest === "string" && latest !== "0.0.0" && !isPrerelease(latest);
  return stable && isPrerelease(version) ? version.replace(/^.*-(\w+)\..*$/, "$1") : "latest";
}

const spec = `${name}@${version}`;
const tag = distTag(view(name, "dist-tags.latest"));
const published = view(spec, "dist.integrity");
const integrity = `sha512-${createHash("sha512").update(fs.readFileSync(tarball)).digest("base64")}`;

if (published === undefined) {
  execFileSync("npm", ["publish", tarball, "--access", "public", "--tag", tag, ...destination], {
    stdio: "inherit",
  });

  console.log(`Published ${spec} as ${tag}`);
} else if (published === integrity) {
  console.log(`${spec} is already on npm with these contents`);
} else {
  throw new Error(`${spec} is already on npm with different contents`);
}

if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `latest=${tag === "latest"}\n`);
}
