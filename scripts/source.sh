#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/dependency-sources.sh
mkdir -p .build dist
stage=$(mktemp -d .build/source.XXXXXXXX)
trap 'rm -rf -- "$stage"' EXIT
out="$stage/extra-media-runtime"
mkdir -p "$out/upstream/webspeak"
if [[ -d .git || -f .git ]]; then
  [[ -z $(git ls-files --others --exclude-standard -- patches protocol runtime gateway scripts) ]] || { echo "Commit untracked Runtime build inputs before packaging" >&2; exit 1; }
  git diff --quiet HEAD -- . || { echo "Commit source changes before packaging corresponding source" >&2; exit 1; }
  git archive HEAD | tar -x -C "$out"
  (cd "$out" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) > "$stage/manifest"
  cp "$stage/manifest" "$out/SOURCE.sha256"
else
  sha256sum -c --quiet SOURCE.sha256
  while read -r hash file; do install -D -m 0644 "$file" "$out/$file"; done < SOURCE.sha256
  cp SOURCE.sha256 "$out/"
fi
(cd upstream/webspeak && sha256sum -c --quiet ../../scripts/upstream-inputs.sha256 && sha256sum -c --quiet ../../gateway/inputs.sha256)
cat scripts/upstream-inputs.sha256 gateway/inputs.sha256 | while read -r hash file; do
  install -D -m 0644 "upstream/webspeak/$file" "$out/upstream/webspeak/$file"
done
cp -R third_party/sources "$out/third_party/"
tar --sort=name --mtime=@0 --numeric-owner --owner=0 --group=0 -cf - -C "$stage" extra-media-runtime | gzip -n > "$stage/source.tar.gz"
mv "$stage/source.tar.gz" dist/source.tar.gz
