#!/bin/sh
# Exercise what a CLI user actually gets: the packed sources, no checkout node_modules.
set -eu
cd "$(dirname "$0")/.."
cli=${PI_AGY_TEST_CLI:-$(command -v pi)}
case "$cli" in
  /*) ;;
  *) cli="$PWD/$cli" ;;
esac
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
archive=$(npm pack --ignore-scripts --silent --pack-destination "$scratch")
tar -xzf "$scratch/$archive" -C "$scratch"
cp -R test "$scratch/package/test"
cd "$scratch/package"
for file in src/index.ts src/live-turn.ts roam/server.ts roam/worker.ts roam/web.tsx roam/plugin.json; do
  test -f "$file" || { echo "Missing package file: $file" >&2; exit 1; }
done
PI_AGY_ACP_LIVE=0 PI_AGY_TEST_CLI="$cli" node --test --test-timeout=30000 test/extension.test.ts
