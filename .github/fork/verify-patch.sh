#!/bin/bash
# Check the rebased maintained commit before any release is published.
set -euo pipefail
version=${1:?release version}
tag="dsh-v${version}"
test "$(python3 -c 'import json; print(json.load(open("package.json"))["version"])')" = "$version"
if ! git cat-file -e "$tag^{commit}" 2>/dev/null; then
  git fetch --no-tags --depth=1 https://github.com/deepseek-ai/deepseek-harness.git "refs/tags/$tag:refs/tags/$tag"
fi
git cat-file -e "$tag^{commit}"
# The original repair must still be present, not only an unrelated patch series.
if git diff --quiet "$tag" HEAD -- packages/core/session-data/src/data-array.ts; then
  echo 'Missing session-data repair in candidate' >&2
  exit 1
fi
if git diff --quiet "$tag" HEAD -- packages/core/session/src/event-data.ts; then
  echo 'Missing immutable event data repair in candidate' >&2
  exit 1
fi
# Later maintained patches are part of the same replay series and must survive every upgrade.
if git diff --quiet "$tag" HEAD -- packages/client/modules/src/index.ts; then
  echo 'Missing eager package-asset read repair in candidate' >&2
  exit 1
fi
if git diff --quiet "$tag" HEAD -- packages/session/session-stats/src/projection.ts; then
  echo 'Missing recent-ten-turn session statistics in candidate' >&2
  exit 1
fi
git diff --check "$tag..HEAD"
test -z "$(git status --porcelain --untracked-files=no)"
