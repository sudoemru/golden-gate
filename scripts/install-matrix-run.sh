#!/bin/sh
# Host side: run the matrix over node 20/22/24 x debian-slim/alpine. Needs docker access.
#   install-matrix-run.sh <rel-dir with tgz + install.sh + SHA256SUMS> <tgz-name>
# Containers are named and removed by name afterwards (no --rm).
REL=$(cd "$1" && pwd); TGZ=$2; HERE=$(cd "$(dirname "$0")" && pwd)
for v in 20 22 24; do for os in bookworm-slim alpine; do
    echo "=== node:$v-$os"
    n=og-matrix-$v-$os-$$
    docker run --name "$n" --user node -v "$REL:/rel:ro" -v "$HERE:/s:ro" "node:$v-$os" sh /s/install-matrix.sh "$TGZ" 2>&1
    docker rm "$n" >/dev/null
done; done
