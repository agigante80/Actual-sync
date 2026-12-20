#!/bin/sh
# TEST BUILD ONLY (#565), branch test/sf300-565, never merged.
# @actual-app/api gives a single-account SimpleFIN bank sync 60 s and a batch
# sync 300 s. This gives the single-account call 300 s too, to measure whether
# slow accounts finish when given more time.
set -eu
F="${1:-node_modules/@actual-app/api/dist/index.js}"
OLD='Array.isArray(acctId) ? 3e5 : 6e4'
n=$(grep -cF "$OLD" "$F" || true)
if [ "$n" != 1 ]; then
    echo "patch-simplefin-timeout: expected the target once in $F, found $n" >&2
    exit 1
fi
sed -i 's/Array.isArray(acctId) ? 3e5 : 6e4/Array.isArray(acctId) ? 3e5 : 3e5/' "$F"
grep -qF 'Array.isArray(acctId) ? 3e5 : 3e5' "$F"
echo "patch-simplefin-timeout: single-account SimpleFIN limit set to 300 s"
