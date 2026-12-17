#!/bin/bash
# Build an unsigned local macOS arm64 candidate using the release's upstream packaging entry point.
set -euo pipefail
version=${1:?release version}
out=${2:?output directory}
test "$(uname -s)-$(uname -m)" = Darwin-arm64
test "$(node -p 'require("./package.json").version')" = "$version"
export DSH_TELEMETRY_DISABLED=1
export CSC_IDENTITY_AUTO_DISCOVERY=false
pnpm install --frozen-lockfile
pnpm run build:native-system
node --import tsx/esm "$(dirname "$0")/vendor-cua.mjs" "$PWD"
pnpm run package:desktop:mac:arm64:unsigned -- --build-version "$version"
mkdir -p "$out"
artifacts=()
while IFS= read -r -d '' file; do
  echo "Desktop artifact: $file"
  cp "$file" "$out/"
  artifacts+=("$(basename "$file")")
done < <(find apps/desktop/.desktop-build -type f -name 'deepseek-harness-*-mac-arm64-*.dmg' -print0)
test "${#artifacts[@]}" -gt 0
app=$(find apps/desktop/.desktop-build -type d -name 'DeepSeek Harness.app' -print -quit)
test -n "$app"
test -f "$app/Contents/Resources/app.asar"
test ! -e "$app/Contents/Resources/app-update.yml"
codesign --verify --deep --strict "$app"
helper="$app/Contents/Resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/dsh-cua-macos"
test -f "$helper/native/bin/darwin-arm64/current.json"
test -n "$(find "$helper/native/bin/darwin-arm64" -type d -name 'DSH Computer Use.app' -print -quit)"
(cd "$out" && shasum -a 256 "${artifacts[@]}" > SHA256SUMS.txt)
test -s "$out/SHA256SUMS.txt"
python3 - "$out" "$app" "$version" <<'PY'
import hashlib, json, pathlib, sys
out, app, version = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), sys.argv[3]
def sha(path):
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1 << 20), b''):
            h.update(block)
    return h.hexdigest()
helper = app/'Contents/Resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/dsh-cua-macos'
metadata = json.loads(pathlib.Path('packages/computer-use/cua-macos/cua-helper.json').read_bytes())
arm64 = next(item for item in metadata['applications'] if item['architecture'] == 'arm64')
bundle = helper/'native/bin/darwin-arm64'/arm64['bundle']/'DSH Computer Use.app'
assert metadata['version'] == version and metadata['teamId'] == 'NAN929V4UM'
assert (bundle/'Contents/MacOS/dsh-cua-native').is_file()
assert (bundle/'Contents/Helpers/dsh-app-cast-helper').is_file()
report = {
    'schemaVersion': 1, 'version': version, 'sourceCommit': metadata['commit'],
    'archiveSha256': sha(app/'Contents/Resources/app.asar'),
    'executableSha256': sha(app/'Contents/MacOS/DeepSeek Harness'),
    'cua': {'nativeBundleEmbedded': True, 'officialNotarizedBundle': True,
            'sourceDigest': metadata['sourceDigest'], 'teamId': metadata['teamId'], 'architecture': 'arm64'},
}
(out/'verification.json').write_text(json.dumps(report, indent=2)+'\n')
print(json.dumps(report))
PY
test -s "$out/verification.json"
