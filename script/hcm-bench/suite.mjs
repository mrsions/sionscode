import assert from "node:assert/strict"
import { join } from "node:path"
import { arms, home, ids, models } from "./fixtures.mjs"
import { run } from "./trial.mjs"

const [out, seed, parallel = "3"] = process.argv.slice(2)
const width = Number(parallel)
assert(out && seed && Number.isInteger(width) && width > 0 && width <= 6)
const jobs = []
for (const [index, problem] of ids.entries()) {
  for (const [n, model] of models.entries()) {
    for (let j = 0; j < arms.length; j++) {
      const arm = arms[(index + n + j) % arms.length]
      const file = Bun.file(join(home, out, `${problem}-${model}-${arm}.json`))
      if (await file.exists()) {
        assert.equal((await file.json()).seed, seed)
        continue
      }
      jobs.push([problem, model, arm])
    }
  }
}
for (let i = 0; i < jobs.length; i += width) {
  const batch = jobs.slice(i, i + width)
  const rows = await Promise.allSettled(batch.map(([problem, model, arm]) => run(out, problem, model, arm, seed)))
  for (const [j, r] of rows.entries()) {
    if (r.status === "fulfilled") console.log(JSON.stringify(r.value))
    else {
      console.error("infrastructure error", batch[j], r.reason.message.slice(0, 350))
      process.exitCode = 1
    }
  }
  if (process.exitCode) break
}
