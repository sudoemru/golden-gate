#!/bin/bash
# W9 helper: runs inside the WRITER container. Writes N todos W9-LAT-<n>, each followed by `sync push`;
# prints "<n> <epoch-ms just before the push started>". Needs OPENGATE_SYNC_KEY in the env.
N=${1:-10}
for i in $(seq 1 "$N"); do
  opengate todo "W9-LAT-$i marker" >/dev/null
  t0=$(date +%s%3N)
  opengate sync push --quiet
  echo "$i $t0"
  sleep 1.5
done
