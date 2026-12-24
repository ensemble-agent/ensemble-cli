#!/usr/bin/env bash
# Cross-compiles standalone Ensemble CLI binaries for Linux, macOS, and Windows.
# Requires Node.js and Bun (https://bun.sh). Used by CI and the release workflow.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

BUN="${BUN:-bun}"
if ! command -v "$BUN" >/dev/null 2>&1; then
  echo "error: bun is required to build standalone binaries (set BUN=/path/to/bun if needed)." >&2
  exit 1
fi

OUT_DIR="${OUT_DIR:-dist-bin}"
VERSION="$(node -e "process.stdout.write(JSON.parse(require('fs').readFileSync('package.json','utf8')).version)")"

npm run build

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

echo "Building Ensemble CLI ${VERSION} standalone binaries into ${OUT_DIR}/"

build_target() {
  local target="$1"
  local name="$2"
  local outfile="$3"
  echo "  - ${name} (${target})"
  "$BUN" build --compile --target="$target" \
    --define "__ENSEMBLE_CLI_VERSION__=\"${VERSION}\"" \
    dist/cli.js --outfile "${OUT_DIR}/${outfile}"
}

build_target bun-linux-x64 ensemble-linux-x64 ensemble-linux-x64
build_target bun-linux-arm64 ensemble-linux-arm64 ensemble-linux-arm64
build_target bun-darwin-x64 ensemble-darwin-x64 ensemble-darwin-x64
build_target bun-darwin-arm64 ensemble-darwin-arm64 ensemble-darwin-arm64
build_target bun-windows-x64 ensemble-windows-x64 ensemble-windows-x64.exe
build_target bun-windows-arm64 ensemble-windows-arm64 ensemble-windows-arm64.exe

(
  cd "$OUT_DIR"
  tar -czf ensemble-linux-x64.tar.gz ensemble-linux-x64
  tar -czf ensemble-linux-arm64.tar.gz ensemble-linux-arm64
  tar -czf ensemble-darwin-x64.tar.gz ensemble-darwin-x64
  tar -czf ensemble-darwin-arm64.tar.gz ensemble-darwin-arm64
  python3 -m zipfile -c ensemble-windows-x64.zip ensemble-windows-x64.exe
  python3 -m zipfile -c ensemble-windows-arm64.zip ensemble-windows-arm64.exe
  rm -f ensemble-linux-x64 ensemble-linux-arm64 ensemble-darwin-x64 ensemble-darwin-arm64 ensemble-windows-x64.exe ensemble-windows-arm64.exe
)

if command -v sha256sum >/dev/null 2>&1; then
  (cd "$OUT_DIR" && sha256sum ensemble-*.tar.gz ensemble-*.zip > SHA256SUMS)
elif command -v shasum >/dev/null 2>&1; then
  (cd "$OUT_DIR" && shasum -a 256 ensemble-*.tar.gz ensemble-*.zip > SHA256SUMS)
else
  echo "error: sha256sum or shasum is required to generate SHA256SUMS." >&2
  exit 1
fi

echo "Created release assets:"
ls -lh "$OUT_DIR"
