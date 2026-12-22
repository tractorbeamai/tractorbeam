// Chooses the version a release spec names. Adapted from Alchemy's
// scripts/release/prepare.ts, Copyright 2026 Functionless Corp., licensed under
// Apache-2.0. Changed to run without dependencies and to reject preview names
// that look like a mistyped version.

const channels = ["alpha", "beta", "rc"] as const;
type Channel = (typeof channels)[number];

type Version = {
  readonly core: readonly [number, number, number];
  readonly pre?: { readonly channel: Channel; readonly n: number };
};

type Release = {
  readonly version: string;
  /** A preview is published under its own name and never committed. */
  readonly preview: boolean;
};

const integer = String.raw`(0|[1-9]\d*)`;

const pattern = new RegExp(
  `^${integer}\\.${integer}\\.${integer}(?:-(${channels.join("|")})\\.${integer})?$`,
);

function parse(text: string): Version | undefined {
  const match = pattern.exec(text);

  if (!match) {
    return undefined;
  }

  const [, major, minor, patch, channel, n] = match;
  const core = [Number(major), Number(minor), Number(patch)] as const;
  return channel ? { core, pre: { channel: channel as Channel, n: Number(n) } } : { core };
}

const format = ({ core, pre }: Version) =>
  `${core.join(".")}${pre ? `-${pre.channel}.${pre.n}` : ""}`;

// A stable version follows every prerelease of the same core.
const rank = ({ core, pre }: Version) => [
  ...core,
  pre ? channels.indexOf(pre.channel) : channels.length,
  pre?.n ?? 0,
];

function isNewer(next: Version, current: Version) {
  const [a, b] = [rank(next), rank(current)];
  const index = a.findIndex((part, i) => part !== b[i]);
  return index !== -1 && a[index]! > b[index]!;
}

export const isPrerelease = (version: string) => version.includes("-");

function bump({ core, pre }: Version, spec: string): Version | undefined {
  const [major, minor, patch] = core;

  // A prerelease graduates to its own version when that already is the bump.
  switch (spec) {
    case "major":
      return { core: pre && minor === 0 && patch === 0 ? core : [major + 1, 0, 0] };
    case "minor":
      return { core: pre && patch === 0 ? core : [major, minor + 1, 0] };
    case "patch":
      return { core: pre ? core : [major, minor, patch + 1] };
    default:
      return undefined;
  }
}

function candidate(current: Version, spec: string): Version | undefined {
  const match = /^(alpha|beta|rc)(?:\.(0|[1-9]\d*))?$/.exec(spec);

  if (!match) {
    return undefined;
  }

  const channel = match[1] as Channel;

  if (match[2] !== undefined) {
    return { core: current.core, pre: { channel, n: Number(match[2]) } };
  }

  if (!current.pre) {
    throw new Error(`${format(current)} is stable. Pass a full version such as x.y.z-${channel}.1`);
  }

  const n = current.pre.channel === channel ? current.pre.n + 1 : 1;
  return { core: current.core, pre: { channel, n } };
}

// npm rejects a dist-tag that reads as a version range, such as v1.
const previewName = /^(?!v\d)[a-z][a-z0-9-]{2,40}$/;
const reserved = /^(alpha|beta|rc|patch|minor|major|latest|next|release|stable)/;

/**
 * The release a spec selects, given the version in the package manifest:
 *
 * - `beta`, `rc` or `alpha`: the next candidate on that channel
 * - `beta.4`: that candidate of the current version
 * - `patch`, `minor` or `major`: the semver bump
 * - `1.2.3` or `1.2.3-beta.4`: exactly that version
 * - any other name: `0.0.0-<name>`, a preview
 *
 * Every version except a preview must be newer than the current one.
 */
export function resolve(currentText: string, spec: string): Release {
  const current = parse(currentText);

  if (!current) {
    throw new Error(`The manifest's version ${currentText} is not x.y.z or x.y.z-<channel>.n`);
  }

  const next = parse(spec) ?? candidate(current, spec) ?? bump(current, spec);

  if (next) {
    if (!isNewer(next, current)) {
      throw new Error(`${format(next)} is not newer than ${currentText}`);
    }

    return { version: format(next), preview: false };
  }

  if (!previewName.test(spec) || reserved.test(spec)) {
    throw new Error(
      `Cannot release ${JSON.stringify(spec)}. Use alpha, beta, rc, beta.4, patch, minor, major, x.y.z or a preview name such as fix-replay`,
    );
  }

  return { version: `0.0.0-${spec}`, preview: true };
}
