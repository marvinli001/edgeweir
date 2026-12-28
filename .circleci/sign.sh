#!/usr/bin/env bash
# Only the tag/branch workflow can issue a signature trusted by existing installations.
set -euo pipefail
ref=$1
digest=$2
repo=$CIRCLE_PROJECT_USERNAME/$CIRCLE_PROJECT_REPONAME
[[ $digest =~ ^sha256:[0-9a-f]{64}$ ]]
test "$(gh api "repos/$repo/commits/$ref" --jq .sha)" = "$CIRCLE_SHA1"
key=$(cat /proc/sys/kernel/random/uuid)
gh workflow run release.yml --ref "$ref" -f request="$key" -f digest="$digest"
for i in {1..90}; do
  run=$(gh run list --workflow release.yml --event workflow_dispatch --commit "$CIRCLE_SHA1" \
    --json displayTitle,databaseId --jq ".[]|select(.displayTitle==\"Sign $key\")|.databaseId")
  if [[ $run =~ ^[1-9][0-9]*$ ]]; then
    echo "https://github.com/$repo/actions/runs/$run"
    for j in {1..100}; do
      status=$(gh run view "$run" --json status,conclusion,headSha)
      test "$(jq -r .headSha <<<"$status")" = "$CIRCLE_SHA1"
      if [[ $(jq -r .status <<<"$status") = completed ]]; then
        test "$(jq -r .conclusion <<<"$status")" = success
        exit 0
      fi
      sleep 12
    done
    break
  fi
  sleep 4
done
echo "Timed out waiting for the signing workflow" >&2
exit 1
