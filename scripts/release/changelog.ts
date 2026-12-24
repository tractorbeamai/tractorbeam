import { execFileSync } from "node:child_process";

const repository = "https://github.com/tractorbeamai/tractorbeam";

const sections = [
  ["feat", "Features"],
  ["fix", "Bug fixes"],
  ["perf", "Performance"],
] as const;

type Commit = {
  readonly hash: string;
  readonly type: string;
  readonly scope: string | undefined;
  readonly subject: string;
  /** What a reader has to change, if the commit says. */
  readonly breaking: string | undefined;
};

/** Reads a conventional commit. Other commits don't appear in release notes. */
export function parseCommit(hash: string, message: string): Commit | undefined {
  const [title = "", ...body] = message.trim().split("\n");
  const match = /^([a-z]+)(?:\(([^)]+)\))?(!)?: +(.+)$/.exec(title);

  if (!match) {
    return undefined;
  }

  const [, type = "", scope, bang, subject = ""] = match;
  const footer = body.map((line) => /^BREAKING[ -]CHANGE: +(.+)$/.exec(line)?.[1]).find(Boolean);
  return { hash, type, scope, subject, breaking: footer ?? (bang ? subject : undefined) };
}

export function render(commits: readonly Commit[]): string {
  const line = ({ hash, scope }: Commit, text: string) =>
    `- ${scope ? `**${scope}:** ` : ""}${text} ([${hash.slice(0, 7)}](${repository}/commit/${hash}))`;

  const groups = [
    {
      title: "Breaking changes",
      lines: commits.flatMap((commit) =>
        commit.breaking === undefined ? [] : [line(commit, commit.breaking)],
      ),
    },
    ...sections.map(([type, title]) => ({
      title,
      lines: commits
        .filter((commit) => commit.type === type && commit.breaking === undefined)
        .map((commit) => line(commit, commit.subject)),
    })),
  ].filter(({ lines }) => lines.length);

  return groups.length
    ? groups.map(({ title, lines }) => `### ${title}\n\n${lines.join("\n")}`).join("\n\n")
    : "No changes to the package's behavior.";
}

const git = (cwd: string, ...args: readonly string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28 }).trim();

/**
 * Notes for the commits that changed the package since the last release tag.
 * With no earlier tag, the notes name no commits: those came before the
 * repository had a public release.
 */
export function releaseNotes(cwd: string): string {
  const tags = git(cwd, "tag", "--list", "v*", "--merged", "HEAD");
  const previous = tags && git(cwd, "describe", "--tags", "--abbrev=0", "--match", "v*");

  if (!previous) {
    return `The first public release. Start with the [README](${repository}/tree/main/packages/pipelines#readme) or the [predictions example](${repository}/tree/main/examples/predictions).`;
  }

  const range = `${previous}..HEAD`;

  const log = git(
    cwd,
    "log",
    "--reverse",
    "--format=%H%x1f%B%x1e",
    range,
    "--",
    "packages/pipelines",
  );

  return render(
    log.split("\u001E").flatMap((entry) => {
      const [hash = "", message = ""] = entry.trim().split("\u001F");
      return parseCommit(hash, message) ?? [];
    }),
  );
}

/** Adds a release to the top of the changelog, unless it's already there. */
export function addRelease(changelog: string, version: string, notes: string): string {
  return section(changelog, version) === undefined
    ? `# Changelog\n\n## ${version}\n\n${notes}\n${changelog.replace("# Changelog\n", "")}`
    : changelog;
}

/** The notes recorded for a version. */
export function section(changelog: string, version: string): string | undefined {
  const [, ...releases] = changelog.split(/^## /m);
  const found = releases.find((text) => text.startsWith(`${version}\n`));
  return found?.slice(version.length).trim();
}
