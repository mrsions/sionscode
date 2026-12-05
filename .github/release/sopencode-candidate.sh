#!/usr/bin/env bash
# GitHub repository activity records when main moved, even for fast-forwards to old commits.
set -euo pipefail
repo="repos/$GITHUB_REPOSITORY"
activity=$(gh api "$repo/activity?ref=refs%2Fheads%2Fmain&per_page=1")
sha=$(jq -er '.[0].after' <<< "$activity")
updated=$(jq -er '.[0].timestamp' <<< "$activity")
head=$(gh api "$repo/git/ref/heads/main" --jq '.object.sha')
if [[ "$sha" != "$head" || "$head" != "$GITHUB_SHA" ]]; then
  echo "main moved; a later run will check the new head."
  exit 0
fi
if (( $(date +%s) - $(date -d "$updated" +%s) < 600 )); then
  echo "main has been quiet for less than ten minutes."
  exit 0
fi
# Serialize claims in the workflow. A pending claim also survives a killed runner.
context=sopencode/npm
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
