#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
mkdir -p .build
stage=$(mktemp -d .build/gateway.XXXXXXXX)
trap 'rm -rf -- "$stage"' EXIT
(cd upstream/webspeak && sha256sum -c --quiet ../../gateway/inputs.sha256)
while read -r digest file; do
  install -D -m 0644 "upstream/webspeak/$file" "$stage/$file"
done < gateway/inputs.sha256
(cd "$stage" && patch --batch --forward --fuzz=0 -p1 < "$root/gateway/webspeak-0.3.3-relay-noredial.patch")
ln -s "$root/upstream/webspeak/node_modules" "$stage/node_modules"
(cd "$stage" && patch --batch --forward --fuzz=0 -p1 < "$root/gateway/webspeak-0.3.3-mapped-ice.patch")
(cd "$stage" && patch --batch --forward --fuzz=0 -p1 < "$root/gateway/webspeak-0.3.3-native-observation.patch")
node upstream/webspeak/node_modules/typescript/bin/tsc -p "$stage/tsconfig.json"
mkdir -p .build/gateway
rm -rf -- .build/gateway/dist
mv "$stage/dist" .build/gateway/dist
ln -sfn "$root/upstream/webspeak/node_modules" .build/gateway/node_modules
cp upstream/webspeak/package.json .build/gateway/package.json
