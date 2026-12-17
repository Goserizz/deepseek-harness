#!/bin/bash
# Check the rebased maintained commit before any release is published.
set -euo pipefail
version=${1:?release version}
tag="dsh-v${version}"
test "$(python3 -c 'import json; print(json.load(open("package.json"))["version"])')" = "$version"
git cat-file -e "$tag^{commit}"
# The original repair must still be present, not only an unrelated patch series.
if git diff --quiet "$tag" HEAD -- packages/core/session-data/src/data-array.ts; then
  echo 'Missing session-data repair in candidate' >&2
  exit 1
fi
if git diff --quiet "$tag" HEAD -- packages/core/session-store/src/event-data.ts; then
  echo 'Missing immutable event data repair in candidate' >&2
  exit 1
fi
git diff --check "$tag..HEAD"
test -z "$(git status --porcelain --untracked-files=no)"
