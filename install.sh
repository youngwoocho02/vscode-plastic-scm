#!/bin/sh
set -e

REPO="youngwoocho02/vscode-plastic-scm"

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
case "$OS" in
  linux)  ;;
  darwin) ;;
  *)      echo "Unsupported OS: $OS (use Windows instructions in README)"; exit 1 ;;
esac

RELEASE=$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest")
URL=$(printf '%s\n' "$RELEASE" | sed -nE 's|.*"browser_download_url":[[:space:]]*"(https://github.com/[^/"]+/[^/"]+/releases/download/[^/"]+/plastic-scm-diff-viewer(-[0-9.]+)?\.vsix)".*|\1|p' | head -n 1)
test -n "$URL" || { echo "No Plastic SCM package found in the latest release." >&2; exit 1; }
DIR=$(mktemp -d)
VSIX="$DIR/plastic-scm-diff-viewer.vsix"
trap 'rm -f "$VSIX"; rmdir "$DIR"' EXIT

echo "Downloading plastic-scm-diff-viewer.vsix..."
curl -fsSL "$URL" -o "$VSIX"

echo "Installing VS Code extension..."
code --install-extension "$VSIX"
