// Replay HumanEval as one long session. No model or model-generated checkpoint is required.
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { ActionOutput } from "../../packages/core/src/session/action-output.ts"
import { FoldPlan } from "../../packages/core/src/session/fold-plan.ts"
import { Hcm } from "../../packages/core/src/session/hcm.ts"
import { toLLMMessages } from "../../packages/core/src/session/runner/to-llm-message.ts"
import { fixture, hash, home, problems, session } from "./fixtures.mjs"
import { contextMode } from "./stores.mjs"

const budget = 1_000_000
const tasks = await problems()
const model = { id: "gpt-6-luna", providerID: "openai" }
const policy = { hcm: true, todo_memory: true }
const sid = "ses_million"
const wire = (messages) => JSON.stringify(toLLMMessages(messages, model))
const normalize = (text) => text.trim().replace(/\s+/g, " ")

// Count the same serialized request history for all cuts. This is a tokenizer measurement,
// not a bill: system prompts, tool schemas and provider-specific message framing are excluded.
async function count(texts) {
  const python = `
import json,sys,tiktoken
enc=tiktoken.get_encoding("o200k_base")
rows=json.load(sys.stdin)
print(json.dumps([len(enc.encode_ordinary(row)) for row in rows]))`
  const p = Bun.spawn(
    ["uv", "run", "--python", "3.13", "--with", "tiktoken==0.12.0", "python", "-X", "utf8", "-c", python],
    { stdin: new Blob([JSON.stringify(texts)]), stdout: "pipe", stderr: "inherit" },
  )
  const result = await new Response(p.stdout).json()
  assert.equal(await p.exited, 0)
  return result
}

const items = tasks.map((task, i) => {
  const item = fixture(task, "one-million")
  const shell = session(item, model, "/bench", "hcm").messages
  for (const [j, m] of shell.entries()) {
    m.id = "msg_" + String(3 * i + j).padStart(26, "0")
    m.time = { created: 3 * i + j, ...(j && { completed: 3 * i + j + 1 }) }
  }
  shell[0].text += " Function: " + task.entry_point
  const tool = shell[1].content[0]
  tool.id = "load_" + i
  tool.native = { itemId: "fc_local_" + i }
  tool.state.input.command += " " + task.entry_point
  return { item, task, shell, tool }
})
const raw = items.flatMap((r) => r.shell)
const original = (item) => item.tool.state.content[0].text
function fill(n) {
  for (const { item, tool } of items) {
    const more = Array.from({ length: n }, (_, i) => `sample ${600 + i} value=${(i * 37 + 11) % 907}`)
    tool.state.content[0].text = [item.output, ...more].join("\n")
  }
}
let [size] = await count([wire(raw)])
fill(Math.floor((budget - size) / (7 * items.length)))
;[size] = await count([wire(raw)])
assert(size <= budget && budget - size < 2_000)
for (const [i, row] of items.entries()) {
  row.tool.state.content[0].text += " sample".repeat(Math.floor((budget - size + i) / items.length))
}
const source = wire(raw)
const before = hash(source)
const report = []
for (const n of [41, 82, 123, 164]) {
  const selected = items.slice(0, n)
  const input = selected.flatMap((r) => r.shell)
  const started = performance.now()
  const history = Hcm.transport(sid, input, policy)
  const current = Hcm.references(history, policy, input, sid)
  const plan = FoldPlan.plan(history, [], policy)
  const folded = FoldPlan.replace(current, plan.ranges)
  const elapsedMs = Math.round(performance.now() - started)
  const views = [input, current, folded].map(wire)
  const [rawTokens, activeTokens, stagedTokens] = await count(views)
  if (n === 164) assert.equal(rawTokens, budget)
  const evidence = selected.filter(
    ({ item }) => views[2].includes("FAIL " + item.entry_point + ":") && views[2].includes(item.receipt),
  ).length
  const recent = folded.slice(-4).every((m, i) => m === current.at(i - 4))
  assert(recent && evidence === n)
  const row = { n, rawTokens, activeTokens, stagedTokens, ranges: plan.ranges.length, evidence, recent, elapsedMs }
  console.log(JSON.stringify(row))
  report.push(row)
  if (n === 164) {
    await Bun.write(join(home, "million-session.json"), JSON.stringify(raw))
    await Bun.write(join(home, "million-cut.json"), views[2])
    await Bun.write(join(home, "million-full.json"), views[0])
  }
}
assert.equal(hash(wire(raw)), before)

// Give the kernel a known block boundary per task and the search index a source per task.
// Supplied locator notes are deterministic. Neither is a measured LLM summarization run.
async function blocks() {
  const { createCore, createInitialState, defaultConfig } = await import(
    pathToFileURL(join(home, "billion/kernel/src/index.ts")).href
  )
  const core = createCore()
  const config = defaultConfig(budget)
  const messages = items.flatMap((row, i) =>
    row.item.history.map((m, j) => ({
      ...m,
      id: `part${i}-${j}`,
      ...(m.toolCallId && { toolCallId: `call_${i}` }),
      text: [row.shell[0].text, row.tool.state.input.command, original(row), row.item.stop][j],
    })),
  )
  const tokenCount = budget
  const turn = core.processTurn({ messages, state: createInitialState(), config, tokenCount })
  const refs = turn.state.messageRefs.byRaw
  const { result, state } = core.applyCompression({
    state: turn.state,
    config,
    messages,
    protectedMessageIds: new Set(),
    ranges: items.map((row, i) => ({
      startRef: refs[`part${i}-0`],
      endRef: refs[`part${i}-3`],
      summary: `Load Python task ${row.task.entry_point}. ${row.item.stop}`,
    })),
  })
  assert.equal(result.blocksCreated, items.length, JSON.stringify(result).slice(0, 400))
  const byID = new Map(messages.map((m) => [m.id, m.text]))
  return (i) => {
    const b = state.blocks.find((b) => b.effectiveMessageIds.includes(`part${i}-2`))
    const ids = core.decompress(b.blockId, state).effectiveMessageIds
    return ids.map((id) => byID.get(id)).join("\n")
  }
}

const lookup = await blocks()
const dir = await mkdtemp(join(home, "million-index-"))
const rows = []
let cm
try {
  cm = await contextMode(home, dir)
  for (const [i, row] of items.entries()) {
    const indexed = await cm.prepare(original(row), `result-${i}`)
    assert.match(indexed, /Indexed.*chunk/i)
  }
  for (const [i, row] of items.entries()) {
    const bytes = Buffer.from(original(row))
    const results = {
      hcm: ActionOutput.page(bytes, ActionOutput.failureRange(1)).text,
      billion: lookup(i),
      context: await cm.call({ queries: [row.task.entry_point] }),
    }
    assert(results.billion.includes(original(row)))
    for (const [arm, text] of Object.entries(results)) {
      rows.push({
        task: row.task.task_id,
        arm,
        bytes: Buffer.byteLength(text),
        match: text.includes(`FAIL ${row.task.entry_point}:`) && text.includes(row.item.receipt),
        entire: normalize(text).includes(normalize(row.task.prompt)),
      })
    }
  }
} finally {
  await cm?.close()
  await rm(dir, { recursive: true, force: true, maxRetries: 4 })
}
const lookupSummary = Object.fromEntries(
  Object.entries(Object.groupBy(rows, (r) => r.arm)).map(([arm, rs]) => [
    arm,
    {
      n: rs.length,
      match: rs.filter((r) => r.match).length,
      entire: rs.filter((r) => r.entire).length,
      meanBytes: Math.round(rs.reduce((n, r) => n + r.bytes, 0) / rs.length),
    },
  ]),
)
console.table(lookupSummary)
await Bun.write(join(home, "million.json"), JSON.stringify({ budget, before, report, lookupSummary, rows }, null, 2))
