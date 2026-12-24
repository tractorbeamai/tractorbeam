#!/usr/bin/env bash
# Commits the stamped manifests and changelog as `chore(release): $VERSION` and
# pushes the commit to main together with its tag, or neither. A rerun after the
# push finds the tag and reuses it. Appends the released commit's `sha` to
# $GITHUB_OUTPUT.
set -euo pipefail

tag="v${VERSION:?}"
git add packages/pipelines/package.json examples/*/package.json pnpm-lock.yaml CHANGELOG.md

if [[ -n "$(git ls-remote --tags origin "refs/tags/$tag")" ]]; then
  git fetch --quiet --force origin "refs/tags/$tag:refs/tags/$tag"

  if [[ "$(git write-tree)" != "$(git rev-parse "$tag^{tree}")" ]]; then
    echo "$tag already exists with different contents" >&2
    exit 1
  fi
else
  export GIT_AUTHOR_NAME="github-actions[bot]" GIT_COMMITTER_NAME="github-actions[bot]"
  export GIT_AUTHOR_EMAIL="41898282+github-actions[bot]@users.noreply.github.com"
  export GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
  git commit --quiet --message "chore(release): $VERSION"
  git tag --force --annotate "$tag" --message "Release $tag"
  git push --atomic origin HEAD:refs/heads/main "refs/tags/$tag"
fi

echo "sha=$(git rev-parse "$tag^{commit}")" >> "${GITHUB_OUTPUT:?}"
