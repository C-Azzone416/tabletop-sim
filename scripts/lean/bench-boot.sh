#!/bin/bash
# Times a server start until /health answers, and the peak memory of the server
# plus everything it launches (migrations run in a child process).
#
#   DATABASE_URL=<local disposable Postgres, not port 5432> \
#     scripts/lean/bench-boot.sh <built-repo-root> <free-port> [runs]
#
# Build the checkout first with: npm run build:server
set -eu
root=$1; port=$2; runs=${3:-5}
case "${DATABASE_URL:?set DATABASE_URL to a local disposable Postgres}" in
  *localhost:5432*|*127.0.0.1:5432*) echo "refusing port 5432" >&2; exit 1 ;;
  *localhost:*|*127.0.0.1:*) ;;
  *) echo "needs a local database with an explicit port" >&2; exit 1 ;;
esac

now() { python3 -c 'import time; print(time.time())'; }
tree_mb() { # resident memory of process $1 and all its descendants
  ps -axo pid=,ppid=,rss= | awk -v root="$1" '
    { parent[$1] = $2; rss[$1] = $3 }
    END {
      for (pid in rss) {
        at = pid
        while (at > 1 && at != root) at = parent[at]
        if (at == root) total += rss[pid]
      }
      print int(total / 1024)
    }'
}

cd "$root/packages/server"
for run in $(seq 1 "$runs"); do
  started=$(now); peak=0; up=no
  PORT=$port NODE_ENV=test ENABLE_DEV_SEED=false node dist/index.js >/dev/null 2>&1 &
  server=$!
  while kill -0 "$server" 2>/dev/null; do
    mb=$(tree_mb "$server"); [ "$mb" -gt "$peak" ] && peak=$mb
    if curl -fs -m 1 "http://127.0.0.1:$port/health" >/dev/null; then up=yes; break; fi
    sleep 0.03
  done
  python3 -c "print('run $run  up=$up  %.2f s  peak $peak MB' % ($(now) - $started))"
  kill "$server" 2>/dev/null || true
  wait "$server" 2>/dev/null || true
done
