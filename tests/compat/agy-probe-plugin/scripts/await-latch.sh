#!/usr/bin/env sh
set -eu

if [ "$#" -lt 1 ] || [ -z "${1:-}" ]; then
  echo "usage: await-latch.sh <latch-path>" >&2
  exit 2
fi

latch_path="$1"
while [ ! -f "$latch_path" ]; do
  sleep 1
done

cat "$latch_path"
