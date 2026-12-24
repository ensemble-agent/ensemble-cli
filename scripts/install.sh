#!/bin/sh
# One-line installer for the Ensemble CLI standalone binaries (Linux and macOS).
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/ensemble-agent/ensemble-cli/main/scripts/install.sh | sh
#
# Environment overrides:
#   ENSEMBLE_VERSION       Release tag to install (default: latest, e.g. v0.1.0)
#   ENSEMBLE_INSTALL_DIR   Installation directory (default: ~/.local/bin)
#   ENSEMBLE_REPO          GitHub repository (default: ensemble-agent/ensemble-cli)
#   ENSEMBLE_BASE_URL      Release base URL or mirror (default: https://github.com/$ENSEMBLE_REPO/releases)

set -eu

REPO="${ENSEMBLE_REPO:-ensemble-agent/ensemble-cli}"
BASE_URL="${ENSEMBLE_BASE_URL:-https://github.com/${REPO}/releases}"
VERSION="${ENSEMBLE_VERSION:-}"
INSTALL_DIR="${ENSEMBLE_INSTALL_DIR:-${HOME}/.local/bin}"
BIN_NAME="ensemble"

fail() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

have() {
  command -v "$1" >/dev/null 2>&1
}

case "$INSTALL_DIR" in
  "~/"*) INSTALL_DIR="${HOME}/${INSTALL_DIR#~/}" ;;
esac

case "$(uname -s)" in
  Linux) OS="linux" ;;
  Darwin) OS="darwin" ;;
  *) fail "Unsupported operating system: $(uname -s). This installer supports Linux and macOS." ;;
esac

case "$(uname -m)" in
  x86_64|amd64) ARCH="x64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *) fail "Unsupported architecture: $(uname -m). Supported architectures: x64, arm64." ;;
esac

# Accept versions with or without the leading "v" (tags are published as vX.Y.Z).
case "$VERSION" in
  [0-9]*) VERSION="v${VERSION}" ;;
esac

ASSET="ensemble-${OS}-${ARCH}.tar.gz"
BINARY_IN_ARCHIVE="ensemble-${OS}-${ARCH}"
if [ -n "$VERSION" ]; then
  RELEASE_BASE="${BASE_URL}/download/${VERSION}"
else
  RELEASE_BASE="${BASE_URL}/latest/download"
fi
ASSET_URL="${RELEASE_BASE}/${ASSET}"
SUMS_URL="${RELEASE_BASE}/SHA256SUMS"

download() {
  url="$1"
  dest="$2"
  if have curl; then
    curl -fsSL "$url" -o "$dest"
  elif have wget; then
    wget -qO "$dest" "$url"
  else
    fail "curl or wget is required to download Ensemble."
  fi
}

TMP_DIR="$(mktemp -d 2>/dev/null || mktemp -d -t ensemble-install)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup 0 1 2 15

printf 'Downloading Ensemble CLI (%s/%s)...\n' "$OS" "$ARCH"
download "$ASSET_URL" "${TMP_DIR}/${ASSET}" || fail "Failed to download ${ASSET_URL}"
download "$SUMS_URL" "${TMP_DIR}/SHA256SUMS" || fail "Failed to download checksums from ${SUMS_URL}"

EXPECTED="$(awk -v file="$ASSET" '$2 == file || $2 == ("*" file) { print $1; exit }' "${TMP_DIR}/SHA256SUMS")"
[ -n "$EXPECTED" ] || fail "No checksum found for ${ASSET} in SHA256SUMS."

if have sha256sum; then
  ACTUAL="$(sha256sum "${TMP_DIR}/${ASSET}" | awk '{print $1}')"
elif have shasum; then
  ACTUAL="$(shasum -a 256 "${TMP_DIR}/${ASSET}" | awk '{print $1}')"
elif have openssl; then
  ACTUAL="$(openssl dgst -sha256 "${TMP_DIR}/${ASSET}" | awk '{print $NF}')"
else
  fail "No SHA-256 tool found (need sha256sum, shasum, or openssl) to verify the download."
fi

[ "$ACTUAL" = "$EXPECTED" ] || fail "Checksum verification failed for ${ASSET}."

tar -xzf "${TMP_DIR}/${ASSET}" -C "$TMP_DIR" || fail "Failed to extract ${ASSET}."
SOURCE_BINARY="${TMP_DIR}/${BINARY_IN_ARCHIVE}"
[ -f "$SOURCE_BINARY" ] || fail "Archive did not contain the expected ${BINARY_IN_ARCHIVE} binary."

if [ ! -d "$INSTALL_DIR" ]; then
  mkdir -p "$INSTALL_DIR" 2>/dev/null || fail "Could not create install directory ${INSTALL_DIR}."
fi
[ -w "$INSTALL_DIR" ] || fail "Install directory ${INSTALL_DIR} is not writable. Set ENSEMBLE_INSTALL_DIR to a writable directory."

DEST="${INSTALL_DIR}/${BIN_NAME}"
TMP_DEST="${INSTALL_DIR}/.${BIN_NAME}.tmp.$$"
cp "$SOURCE_BINARY" "$TMP_DEST" || fail "Failed to copy binary into ${INSTALL_DIR}."
chmod 0755 "$TMP_DEST"
mv -f "$TMP_DEST" "$DEST" || fail "Failed to install ${DEST}."

printf 'Installed %s to %s\n' "$("$DEST" --version 2>/dev/null || printf 'ensemble')" "$DEST"
case ":${PATH:-}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    printf '\nAdd it to your PATH:\n'
    printf '  export PATH="%s:$PATH"\n' "$INSTALL_DIR"
    printf 'Then run: ensemble --help\n'
    ;;
esac
