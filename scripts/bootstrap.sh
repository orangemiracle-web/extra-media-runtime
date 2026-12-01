#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mapfile -t pin < UPSTREAM
test "$(node -p 'process.versions.node.split(".")[0]')" = 24
if [[ ! -d upstream/webspeak ]]; then
  git clone --depth 1 --branch "${pin[1]}" "${pin[0]}" upstream/webspeak
fi
if [[ -d upstream/webspeak/.git ]]; then
  test "$(git -C upstream/webspeak rev-parse HEAD)" = "${pin[2]}"
fi
(cd upstream/webspeak && sha256sum -c --quiet ../../scripts/upstream-inputs.sha256 && sha256sum -c --quiet ../../gateway/inputs.sha256)
npm --prefix upstream/webspeak ci --ignore-scripts --no-audit --no-fund
npm --prefix upstream/webspeak/web ci --ignore-scripts --no-audit --no-fund
