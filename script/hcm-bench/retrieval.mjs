// Full public corpus, no inference. One independent lookup per condition.
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { ActionOutput } from "../../packages/core/src/session/action-output.ts"
import { fixture, home, problems } from "./fixtures.mjs"
import { billion, contextMode } from "./stores.mjs"

const normalize = (text) => text.trim().replace(/\s+/g, " ")
const rows = []
for (const task of await problems()) {
  const f = fixture(task, "one-lookup")
  const dir = await mkdtemp(join(home, "index-"))
  let cm
  try {
    const bc = await billion(home, f.history)
    const { block } = bc.prepare(`Python task: ${task.entry_point}. ${f.stop}`)
    cm = await contextMode(home, dir)
    const indexed = await cm.prepare(f.output)
    assert.match(indexed, /Indexed.*chunk/i)
    const page = ActionOutput.page(Buffer.from(f.output), ActionOutput.failureRange(1))
    assert.equal(page.status, "ok")
    const results = {
      hcm: page.text,
      billion: await bc.call({ blockId: block }),
      context: await cm.call({ queries: [task.entry_point] }),
    }
    // Sensitivity analysis recorded separately from the default lookup.
    for (const limit of [1024, 2048, 3072]) {
      results["hcm-" + limit] = ActionOutput.page(Buffer.from(f.output), {
        ...ActionOutput.failureRange(1),
        limit,
      }).text
    }
    results["context-pair"] = await cm.call({ queries: [task.entry_point, "Receipt"] })
    for (const [arm, text] of Object.entries(results)) {
      rows.push({
        arm,
        task: f.task_id,
        kind: f.kind,
        bytes: Buffer.byteLength(text),
        receipt: text.includes(f.receipt) && text.includes(`FAIL ${f.entry_point}:`),
        entire: normalize(text).includes(normalize(task.prompt)),
      })
    }
    // Byte-exact invariants for transports that claim reversible storage.
    assert(results.billion.includes(f.output))
    const next =
      page.next === undefined ? "" : ActionOutput.page(Buffer.from(f.output), { call: 1, offset: page.next }).text
    assert((page.text + next).includes(task.prompt))
  } finally {
    await cm?.close()
    await rm(dir, { force: true, recursive: true, maxRetries: 4 })
  }
}

const summary = {}
for (const [arm, group] of Object.entries(Object.groupBy(rows, (x) => x.arm))) {
  const bytes = group.reduce((n, r) => n + r.bytes, 0)
  summary[arm] = {
    n: group.length,
    receipt: group.filter((r) => r.receipt).length,
    entire: group.filter((r) => r.entire).length,
    bytes,
    meanBytes: Math.round(bytes / group.length),
  }
}
console.table(summary)
await Bun.write(join(home, "retrieval.json"), JSON.stringify({ summary, rows }, null, 2))
