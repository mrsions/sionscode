#!/usr/bin/env bash
# Package the CLI build output under the fork's npm names. Run from the repository root.
set -euo pipefail
version=${OPENCODE_VERSION:?}
targets=(linux-{arm64,x64,x64-baseline} linux-{arm64,x64,x64-baseline}-musl darwin-{arm64,x64,x64-baseline} windows-{arm64,x64,x64-baseline})
output="$PWD/dist/sions-npm"
wrapper=$(mktemp -d)
mkdir -p "$output" "$wrapper/bin"
deps='{}'
url=git+https://github.com/mrsions/sionscode.git
for target in "${targets[@]}"; do
  dir="packages/cli/dist/cli-$target"
  binary="$dir/bin/scode"
  if [[ "$target" == windows-* ]]; then binary+=.exe; fi
  test -s "$binary"
  chmod 755 "$binary"
  name="sions-$target"
  jq -e --arg name "$name" --arg url "$url" --arg version "$version" --arg source "@opencode/cli-$target" '
    select(.name == $source and .version == $version) |
    {name: $name, version, os, cpu, license, repository: {type: "git", url: $url}, files: ["bin"]}
  ' "$dir/package.json" > "$dir/fork.json"
  mv "$dir/fork.json" "$dir/package.json"
  cp LICENSE "$dir/"
  npm pack "./$dir" --ignore-scripts --pack-destination "$output" --silent
  deps=$(jq -c --arg name "$name" --arg version "$version" '.[$name] = $version' <<< "$deps")
done

cp packages/cli/bin/opencode.cjs "$wrapper/bin/scode.cjs"
chmod 755 "$wrapper/bin/scode.cjs"
cp LICENSE README.md "$wrapper/"
jq -n --arg version "$version" --arg url "$url" --argjson deps "$deps" '{
  name: "sionscode", version: $version, description: "sionscode TUI and web CLI",
  license: "MIT", repository: {type: "git", url: $url}, bin: {scode: "bin/scode.cjs", sions: "bin/scode.cjs"},
  os: ["linux", "darwin", "win32"], cpu: ["x64", "arm64"], optionalDependencies: $deps
}' > "$wrapper/package.json"
npm pack "$wrapper" --ignore-scripts --pack-destination "$output" --silent
