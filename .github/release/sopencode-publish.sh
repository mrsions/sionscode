#!/usr/bin/env bash
# Publish the installer only after all of its exact platform versions are visible.
set -euo pipefail
version=${OPENCODE_VERSION:?}
dir="$PWD/dist/sopencode-npm"
api="repos/$GITHUB_REPOSITORY/git/ref/heads/main"
current() {
  local head
  head=$(gh api "$api" --jq '.object.sha') || exit 1
  if [[ "$head" != "$GITHUB_SHA" ]]; then
    echo "main advanced. Skipping the remaining publication for $GITHUB_SHA."
    echo "superseded=true" >> "$GITHUB_OUTPUT"
    exit 0
  fi
}

current
wrapper="$dir/sopencode-$version.tgz"
targets=$(tar -xOf "$wrapper" package/package.json | jq -er '.optionalDependencies | keys[]')
for name in $targets; do
  npm publish "$dir/$name-$version.tgz" --tag latest --access public --ignore-scripts
done
for name in $targets; do
  # Registry visibility can lag a successful publish. Poll metadata without repeating the upload.
  for attempt in {1..60}; do
    if [[ "$(npm view "$name@$version" version --prefer-online --fetch-retries=0)" == "$version" ]]; then break; fi
    if [[ "$attempt" == 60 ]]; then echo "::error::$name@$version is not visible"; exit 1; fi
    sleep 10
  done
done
current
npm publish "$wrapper" --tag latest --access public --ignore-scripts
