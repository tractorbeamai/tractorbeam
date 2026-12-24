import { execFileSync } from "node:child_process";

const repository = "https://github.com/tractorbeamai/tractorbeam";

const sections = [
  ["breaking", "🚨 Breaking changes"],
  ["feat", "🚀 Features"],
  ["fix", "🐞 Bug fixes"],
  ["perf", "⚡ Performance"],
] as const;

type Note = { type: string; scope: string[]; text: string };

function conventional(line: string) {
  const match = /^([a-z]+)(?:\(([^)]+)\))?(!)?: +(.+)$/.exec(line);

  if (!match) {
    return;
  }

  const [, type, scope, bang, text] = match;
  return { type: bang ? "breaking" : type!, scope: scope?.split("/") ?? [], text: text! };
}

/** GitHub wraps the PR body in the squash commit, including long bullets. */
function bullets(body: string) {
  const block = body
    .split(/^## Release notes[ \t]*$/im)[1]
    ?.trim()
    .split(/^(?:#|---|BREAKING[ -]CHANGE:|Co-authored-by:|[ \t]*$)/im)[0];

  if (!block?.startsWith("- ")) {
    return [];
  }

  const notes: Note[] = [];

  for (const item of block.slice(2).split(/\n- /)) {
    const note = conventional(item.replace(/\n\s*/g, " ").trim());

    if (!note || !sections.some(([type]) => type === note.type)) {
      return [];
    }

    notes.push(note);
  }

  return notes;
}

export function parseCommit(hash: string, message: string, authors: string[]) {
  const [title = "", ...lines] = message.trim().split("\n");
  const pr = / \(#(\d+)\)$/.exec(title);
  const summary = conventional(title.slice(0, pr?.index));
  const body = lines.join("\n");
  const notes = bullets(body);

  const footer = /^BREAKING[ -]CHANGE: +(.+(?:\n(?![\w-]+:|#|---|- ).+)*)/m
    .exec(body)?.[1]
    ?.replace(/\n\s*/g, " ");

  if (footer) {
    notes.unshift({ type: "breaking", scope: summary?.scope ?? [], text: footer });
  } else if (
    summary &&
    (!notes.length ||
      (summary.type === "breaking" && !notes.some((note) => note.type === "breaking")))
  ) {
    notes.unshift(summary);
  }

  const people = [...new Set(authors)].filter((name) => name && !/\[bot\]$|^Amp$/i.test(name));
  const by = people.length ? ` by ${people.map((name) => `**${name}**`).join(", ")}` : "";
  const pull = pr ? ` in [#${pr[1]}](${repository}/pull/${pr[1]})` : "";
  const source = `${by}${pull} ([${hash.slice(0, 7)}](${repository}/commit/${hash}))`.trim();
  return notes
    .filter((note) => sections.some(([type]) => type === note.type))
    .map((note) => ({ ...note, source }));
}

function grouped(notes: Note[], depth = 0): string[] {
  const pad = "  ".repeat(depth);
  const groups = Map.groupBy(notes, (note) => note.scope[depth]);
  const lines = (groups.get(undefined) ?? []).map((note) => `${pad}- ${note.text}`);
  groups.delete(undefined);

  const inline = [...groups.values()].every(
    (items) => items.length === 1 && items[0]!.scope.length === depth + 1,
  );

  for (const [name, items] of groups) {
    const label = `${pad}- **${name}**:`;

    if (inline) {
      lines.push(`${label} ${items[0]!.text}`);
    } else {
      lines.push(label, ...grouped(items, depth + 1));
    }
  }

  return lines;
}

export function render(notes: (Note & { source: string })[]): string {
  // A single squash can account for the whole release. Credit it once.
  const shared = notes.length > 1 && notes.every((note) => note.source === notes[0]!.source);

  const groups = sections.flatMap(([type, title]) => {
    const items = notes
      .filter((note) => note.type === type)
      .map((note) => ({
        ...note,
        text: shared ? note.text : `${note.text} · ${note.source}`,
      }));

    return items.length ? [`### ${title}\n\n${grouped(items).join("\n")}`] : [];
  });

  if (shared) {
    groups.push(notes[0]!.source.replace(/^by /, "By "));
  }

  return groups.join("\n\n") || "No changes to the package's behavior.";
}

const git = (cwd: string, ...args: readonly string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28 }).trim();

/**
 * Notes for the commits that changed the package since the last release tag.
 * With no earlier tag, the notes name no commits: those came before the
 * repository had a public release.
 */
export function releaseNotes(cwd: string, version: string): string {
  const tags = git(cwd, "tag", "--list", "v*", "--merged", "HEAD");
  const previous = tags && git(cwd, "describe", "--tags", "--abbrev=0", "--match", "v*");

  if (!previous) {
    return `The first public release. Start with the [README](${repository}/tree/v${version}/packages/pipelines#readme).`;
  }

  const range = `${previous}..HEAD`;

  const log = git(
    cwd,
    "log",
    "--reverse",
    "--format=%H%x1f%an%x1f%(trailers:key=Co-authored-by,valueonly)%x1f%B%x1e",
    range,
    "--",
    "packages/pipelines",
  );

  const notes = render(
    log.split("\u001E").flatMap((entry) => {
      const [hash = "", author = "", trailers = "", message = ""] = entry.trim().split("\u001F");
      const coauthors = [...trailers.matchAll(/^(.+?) <[^>]+>$/gm)].map((match) => match[1]!);
      return parseCommit(hash, message, [author, ...coauthors]);
    }),
  );

  return `${notes}\n\n[View changes on GitHub](${repository}/compare/${previous}...v${version})`;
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
