// Run once in an empty external fixture directory. The fork's dependency graph stays unchanged.
import { $ } from "bun"
import assert from "node:assert/strict"
import { mkdir, readdir } from "node:fs/promises"
import { join } from "node:path"
import { home, problems } from "./fixtures.mjs"

await mkdir(home, { recursive: true })
assert.equal((await readdir(home)).length, 0, "Choose an empty HCM_BENCH_HOME")
const dependencies = { "context-mode": "2.2.23", pyodide: "0.29.3" }
await Bun.write(join(home, "package.json"), JSON.stringify({ private: true, dependencies }))

async function checkout(name, repo, commit, sparse) {
  const dir = join(home, name)
  await $`git init --quiet ${dir}`
  await $`git -C ${dir} remote add origin https://github.com/${repo}.git`
  if (sparse) {
    await $`git -C ${dir} sparse-checkout set ${sparse}`
    await $`git -C ${dir} fetch -q --depth 1 --filter=blob:none origin ${commit}`
  } else {
    await $`git -C ${dir} fetch -q --depth 1 origin ${commit}`
  }
  await $`git -C ${dir} checkout --quiet --detach ${commit}`
  assert.equal((await $`git -C ${dir} rev-parse HEAD`.text()).trim(), commit)
}

await Promise.all([
  checkout("human-eval", "openai/human-eval", "b9453e8f1865df0a0057a1383767caa400acfbcf"),
  checkout("billion", "ranxianglei/billion-context", "9c4e7d4b4e6df7272387fee4f18ad6fac55d2c8b", "kernel"),
  $`npm install --prefix ${home} --no-audit --no-fund --ignore-scripts`.cwd(home),
])
console.log("HumanEval:", (await problems()).length, dependencies)
