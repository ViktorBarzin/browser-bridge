#!/bin/sh
# Installs the browser-bridge CLI from the latest GitHub release.
#
#   curl -fsSL https://github.com/ViktorBarzin/browser-bridge/releases/latest/download/install-cli.sh | sh
#
# It picks the binary for this OS and CPU, checks it against the release's
# SHA256SUMS, and puts it in $BB_INSTALL_DIR, else ~/.local/bin. Nothing here
# needs root. On Windows, download browser-bridge-windows-amd64.exe from the
# release page instead, or run: go install github.com/ViktorBarzin/browser-bridge/cmd/browser-bridge@latest
set -eu

repo="${BB_REPO:-ViktorBarzin/browser-bridge}"
version="${BB_VERSION:-latest}"
dir="${BB_INSTALL_DIR:-$HOME/.local/bin}"

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) echo "browser-bridge: no prebuilt CLI for $(uname -s); use go install github.com/$repo/cmd/browser-bridge@latest" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) echo "browser-bridge: no prebuilt CLI for $(uname -m); use go install github.com/$repo/cmd/browser-bridge@latest" >&2; exit 1 ;;
esac

if [ "$version" = latest ]; then
  base="https://github.com/$repo/releases/latest/download"
else
  base="https://github.com/$repo/releases/download/$version"
fi
name="browser-bridge-$os-$arch"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -fsSL "$base/$name" -o "$tmp/$name"
curl -fsSL "$base/SHA256SUMS" -o "$tmp/SHA256SUMS"

want="$(grep " $name\$" "$tmp/SHA256SUMS" | cut -d' ' -f1)"
if command -v sha256sum >/dev/null 2>&1; then
  got="$(sha256sum "$tmp/$name" | cut -d' ' -f1)"
else
  got="$(shasum -a 256 "$tmp/$name" | cut -d' ' -f1)"
fi
if [ -z "$want" ] || [ "$want" != "$got" ]; then
  echo "browser-bridge: checksum mismatch for $name, not installing" >&2
  exit 1
fi

mkdir -p "$dir"
chmod 0755 "$tmp/$name"
mv "$tmp/$name" "$dir/browser-bridge"
echo "installed $("$dir/browser-bridge" --version 2>/dev/null || echo browser-bridge) to $dir/browser-bridge"
case ":$PATH:" in
  *":$dir:"*) ;;
  *) echo "add $dir to your PATH" ;;
esac
echo "next: browser-bridge login --server <your server URL>"
