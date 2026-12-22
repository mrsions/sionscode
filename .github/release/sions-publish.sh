#!/usr/bin/env bash
# Publish the installer only after all of its exact platform versions are visible.
set -euo pipefail
version=${OPENCODE_VERSION:?}
dir="$PWD/dist/sions-npm"
api="repos/$GITHUB_REPOSITORY/git/ref/heads/main"
# One shared budget, including uploads and the wrapper, not 12 independent waits.
# Leave room for checkout/setup and bounded in-flight requests in the 60 minute job.
deadline=$(( $(date +%s) + 45 * 60 ))
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
declare -A integrity

within_deadline() {
  if (( $(date +%s) >= deadline )); then
    echo "::error::Registry visibility deadline exceeded; installer publication is blocked."
    exit 1
  fi
}

current() {
  local head
  head=$(timeout --kill-after=5s 20s gh api "$api" --jq '.object.sha') || exit 1
  if [[ "$head" != "$GITHUB_SHA" ]]; then
    echo "main advanced. Skipping the remaining publication for $GITHUB_SHA."
    echo "superseded=true" >> "$GITHUB_OUTPUT"
    exit 0
  fi
}

current
wrapper="$dir/sionscode-$version.tgz"
targets=$(tar -xOf "$wrapper" package/package.json | jq -er --arg version "$version" '
  select(.name == "sionscode" and .version == $version) | .optionalDependencies |
  select(length > 0 and all(to_entries[]; .value == $version and
    (.key | test("^sions-(linux|darwin|windows)-[a-z0-9-]+$")))) | keys[]')
for name in $targets sionscode; do
  file="$dir/$name-$version.tgz"
  tar -xOf "$file" package/package.json | jq -e --arg name "$name" --arg version "$version" \
    '.name == $name and .version == $version' > /dev/null
  integrity[$name]="sha512-$(openssl dgst -sha512 -binary "$file" | openssl base64 -A)"
done

# 0: exact artifact visible, 1: not yet visible, 2: unsafe to continue.
visible() {
  local name=$1 status=0
  timeout --kill-after=5s 20s npm view "$name@$version" --json --prefer-online --fetch-retries=0 --fetch-timeout=15000 \
    > "$scratch/metadata" 2> "$scratch/error" || status=$?
  if (( status != 0 )); then
    if (( status == 124 )) || jq -e '.error.code | IN("E404", "E429", "E500", "E502", "E503", "E504",
      "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND")' "$scratch/metadata" > /dev/null 2>&1; then
      return 1
    fi
    cat "$scratch/error" >&2
    echo "::error::Cannot read metadata for $name@$version"
    return 2
  fi
  if ! jq -e --arg name "$name" --arg version "$version" --arg integrity "${integrity[$name]}" \
    '.name == $name and .version == $version and .dist.integrity == $integrity' "$scratch/metadata" > /dev/null; then
    echo "::error::$name@$version metadata or tarball integrity differs from this run."
    return 2
  fi
}

publish_once() {
  local name=$1 status=0
  within_deadline
  current
  visible "$name" || status=$?
  if (( status == 0 )); then
    echo "Verified existing $name@$version against this run's tarball."
    return
  fi
  (( status == 1 )) || exit 1
  # Only a confirmed E404 permits an upload. Other lookup failures are not absence.
  if ! jq -e '.error.code == "E404"' "$scratch/metadata" > /dev/null 2>&1; then
    echo "::error::Cannot establish whether $name@$version already exists."
    exit 1
  fi
  within_deadline
  current
  within_deadline
  if ! timeout --kill-after=5s 120s npm publish "$dir/$name-$version.tgz" --tag latest --access public \
    --ignore-scripts --fetch-retries=0 --fetch-timeout=90000; then
    # A failed response can still mean accepted upload (or a conflict on rerun).
    # Never upload it again: only identical registry metadata can unlock the wrapper.
    echo "::warning::Publish response failed for $name@$version; waiting for verified metadata without reupload."
  fi
}

wait_visible() {
  local pending=("$@") remaining name status
  while (( ${#pending[@]} )); do
    within_deadline
    current
    remaining=()
    for name in "${pending[@]}"; do
      within_deadline
      status=0
      visible "$name" || status=$?
      case $status in
        0) echo "Verified $name@$version" ;;
        1) remaining+=("$name") ;;
        *) exit 1 ;;
      esac
    done
    pending=("${remaining[@]}")
    if (( ${#pending[@]} )); then
      echo "Waiting for ${pending[*]} (shared 45 minute deadline)."
      sleep 15
    fi
  done
}

for name in $targets; do publish_once "$name"; done
wait_visible $targets
current
publish_once sionscode
wait_visible sionscode
current
