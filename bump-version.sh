#!/bin/sh
# Bump the app version: every open phone reloads by itself within about a minute (docs/version.json).
# Usage: ./bump-version.sh live-20261212a   (run from the repo root, then commit and push)
set -e
new="$1"; [ -n "$new" ] || { echo "usage: $0 NEW_VERSION"; exit 1; }
old=$(sed -n 's/.*"v":"\([^"]*\)".*/\1/p' docs/version.json)
sed -i "s/$old/$new/g" docs/index.html
printf '{"v":"%s"}\n' "$new" > docs/version.json
echo "$old -> $new"
