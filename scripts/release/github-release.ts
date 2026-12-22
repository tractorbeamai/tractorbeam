// Creates the GitHub release for $VERSION from its CHANGELOG.md section, unless
// one exists. $LATEST says whether npm's `latest` points at this version.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";

import { section } from "./changelog.ts";

const { VERSION: version, LATEST: latest } = process.env;
const notes = section(fs.readFileSync("CHANGELOG.md", "utf8"), version ?? "");

if (!notes) {
  throw new Error(`CHANGELOG.md has no notes for ${version}`);
}

const tag = `v${version}`;

const gh = (args: readonly string[], input?: string) =>
  spawnSync("gh", args, { encoding: "utf8", ...(input !== undefined && { input }) });

if (gh(["release", "view", tag]).status === 0) {
  console.log(`${tag} already has a GitHub release`);
} else {
  // GitHub can't mark a prerelease as latest, so a beta that npm installs by
  // default is an ordinary release here.
  const standing = latest === "true" ? ["--latest"] : ["--latest=false", "--prerelease"];
  const args = ["release", "create", tag, "--verify-tag", "--title", tag, "--notes-file", "-"];
  const { status, stdout, stderr } = gh([...args, ...standing], notes);

  if (status !== 0) {
    throw new Error(`gh release create failed: ${stderr}`);
  }

  console.log(stdout.trim());
}
