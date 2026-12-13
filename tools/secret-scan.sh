#!/usr/bin/env bash
# Fails if the public tree looks like it contains a credential or the private design doc.
set -euo pipefail
cd "$(dirname "$0")/.."
found=0
pattern='dp\.pt\.|BEGIN [A-Z ]*PRIVATE KEY|AKIA[0-9A-Z]{16}|sk_live_|simplefin.org/simplefin'
if grep -RInE --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=.wrangler --exclude=secret-scan.sh "$pattern" . ; then
  found=1
fi
if grep -RInE --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=.wrangler 'https://[^/[:space:]]+:[^/[:space:]@]+@' . ; then
  found=1
fi
if find . -path ./node_modules -prune -o -path ./.git -prune -o -iname '*penny-spec*' -print | grep -q . ; then
  echo "design doc must not be committed"
  found=1
fi
if [[ "$found" -ne 0 ]]; then
  echo "secret scan failed"
  exit 1
fi
echo "secret scan ok"
