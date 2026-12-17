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
pnpm run package:desktop:mac:arm64:unsigned -- --build-version "$version"
mkdir -p "$out"
find apps/desktop/.desktop-build -type f \( -name '*.dmg' -o -name '*.zip' \) -print
found=$(find apps/desktop/.desktop-build -type f \( -name '*.dmg' -o -name '*.zip' \) -print -quit)
test -n "$found"
find apps/desktop/.desktop-build -type f \( -name '*.dmg' -o -name '*.zip' \) -exec cp {} "$out/" \;
app=$(find apps/desktop/.desktop-build -type d -name 'DeepSeek Harness.app' -print -quit)
test -n "$app"
test -f "$app/Contents/Resources/app.asar"
test ! -e "$app/Contents/Resources/app-update.yml"
codesign --verify --deep --strict "$app"
shasum -a 256 "$out"/* > "$out/SHA256SUMS.txt"
