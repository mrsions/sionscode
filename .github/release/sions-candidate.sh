#!/usr/bin/env bash
set -euo pipefail
repo="repos/$GITHUB_REPOSITORY"
sha=$GITHUB_SHA
head=$(gh api "$repo/git/ref/heads/main" --jq '.object.sha')
if [[ "$sha" != "$head" ]]; then
  echo "main moved; a later run will check the new head."
  exit 0
fi
if [[ "$GITHUB_EVENT_NAME" != push ]]; then
  # Recovery checks use branch activity, not the age of the commit being promoted.
  activity=$(gh api "$repo/activity?ref=refs%2Fheads%2Fmain&per_page=1")
  updated=$(jq -er '.[0].timestamp' <<< "$activity")
  if [[ "$(jq -er '.[0].after' <<< "$activity")" != "$sha" ]] || (( $(date +%s) - $(date -d "$updated" +%s) < 600 )); then
    echo "No matching main update at least ten minutes old."
    exit 0
  fi
fi
# Serialize claims in the workflow. A pending claim also survives a killed runner.
context=sions/npm
statuses=$(gh api --paginate --slurp "$repo/commits/$sha/statuses?per_page=100")
if jq -e --arg context "$context" 'any(.[][]; .context == $context)' <<< "$statuses" >/dev/null; then
  echo "Already attempted npm publication for $sha."
  exit 0
fi
if [[ "$AUTH_CONFIGURED" != true ]]; then
  echo "::notice::Configure npm publishing credentials to enable publication."
  exit 0
fi
gh api --method POST "$repo/statuses/$sha" -f state=pending -f context="$context" \
  -f description="Claimed for npm publication" -f target_url="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID" --silent
echo "publish=true" >> "$GITHUB_OUTPUT"
