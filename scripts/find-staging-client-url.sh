#!/usr/bin/env bash
# Prints the URL of the develop client deployment for a commit, for the Staging
# Smoke Check. Staging has no stable address: each `vercel deploy` from
# deploy-vercel.yml gets a new per-deployment URL and no branch alias, so the
# URL is read from that run's log. Exits non-zero, printing no URL, if it
# cannot be found.
#
# Usage: GH_TOKEN=... find-staging-client-url.sh <owner/repo> <sha>
set -euo pipefail

repo="${1:?usage: find-staging-client-url.sh <owner/repo> <sha>}"
sha="${2:?usage: find-staging-client-url.sh <owner/repo> <sha>}"

list_runs() {
  gh run list --repo "$repo" --workflow deploy-vercel.yml --branch develop --event push \
    --limit 1 --json databaseId --jq '.[0].databaseId // empty' "$@"
}

# The deploy run starts from the same push, so allow it a moment to appear.
run_id=""
for _ in 1 2 3 4 5 6; do
  run_id="$(list_runs --commit "$sha")"
  [ -n "$run_id" ] && break
  sleep "${DEPLOY_RUN_POLL_SECONDS:-10}"
done

if [ -n "$run_id" ]; then
  # A failed or cancelled deploy of this commit is a failure, not a reason to
  # check an older build.
  if ! gh run watch "$run_id" --repo "$repo" --exit-status >&2; then
    echo "FAIL: the Deploy to Vercel run $run_id for $sha did not succeed." >&2
    exit 1
  fi
else
  # Docs-only pushes are not deployed (paths-ignore), so staging is still the
  # last successful develop deployment.
  echo "No deploy run for $sha; using the last successful develop deployment." >&2
  run_id="$(list_runs --status success)"
  if [ -z "$run_id" ]; then
    echo "FAIL: no successful develop deploy run found." >&2
    exit 1
  fi
fi

log="$(gh run view "$run_id" --repo "$repo" --log)"
url="$(printf '%s\n' "$log" \
  | grep -oE 'Preview +https://tabletop-[a-z0-9]+-c-azzone416s-projects\.vercel\.app' \
  | grep -oE 'https://.*' | tail -n 1 || true)"

if [ -z "$url" ]; then
  echo "FAIL: deploy run $run_id has no preview URL in its log." >&2
  exit 1
fi

echo "Client deployment from run $run_id: $url" >&2
echo "$url"
