#!/usr/bin/env bash
# Reconstruct the audited source archives of the bundled browser dependencies.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .build third_party/sources
if sha256sum -c --quiet third_party/SHA256SUMS 2>/dev/null; then exit 0; fi
work=$(mktemp -d .build/sources.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
while read -r name prefix repo commit; do
  git init -q "$work/$name"
  git -C "$work/$name" fetch -q --depth=1 "https://github.com/$repo.git" "$commit"
  git -C "$work/$name" archive --prefix="$prefix/" --format=tar.gz "$commit" > "$work/$name.tar.gz"
done < third_party/git-sources
curl --fail --silent --show-error --location --proto '=https' https://registry.npmjs.org/wasm-feature-detect/-/wasm-feature-detect-1.8.0.tgz -o "$work/wasm-feature-detect-1.8.0.tgz"
while read -r digest dest; do
  file="$work/$(basename "$dest")"
  echo "$digest  $file" | sha256sum -c --quiet -
  mv "$file" "$dest"
done < third_party/SHA256SUMS
