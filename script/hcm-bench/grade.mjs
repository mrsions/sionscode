import assert from "node:assert/strict"
import { join } from "node:path"
import { arms, fixture, hash, home, ids, models, problems } from "./fixtures.mjs"

async function check({ prompt, test, entry_point }, completion) {
  if (typeof completion !== "string" || completion.length === 0) return "invalid-response"
  const child = Bun.spawn(
    ["node", "--permission", `--allow-fs-read=${join(home, "node_modules")}`, join(import.meta.dir, "python.mjs")],
    {
      cwd: home,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const stdout = new Response(child.stdout).text()
  const stderr = new Response(child.stderr).text()
  const limit = setTimeout(() => child.kill(), 15000)
  try {
    child.stdin.write(JSON.stringify({ prompt, test, entry_point, completion }))
    child.stdin.end()
    const exit = await child.exited
    if (child.signalCode) return "timeout"
    assert.equal(exit, 0, (await stderr).slice(-1000))
    return await stdout
  } finally {
    clearTimeout(limit)
  }
}

function original(row, tool) {
  if (tool.status !== "completed") return ""
  if (row.arm === "context" && tool.name === "bench_ctx_search") return tool.result
  if (row.arm === "billion" && tool.name === "bench_decompress" && tool.input.blockId === row.block.block)
    return tool.result
  if (tool.name !== "recall_action" || tool.input.messageID !== row.sourceID) return ""
  let page
  try {
    page = JSON.parse(tool.result)
  } catch {
    return ""
  }
  if (page.status === "ok") return page.text
  return page.messages?.find((m) => m.messageID === row.sourceID)?.calls?.[0]?.output ?? ""
}

async function grade(row, task) {
  const f = fixture(task, row.seed)
  assert.equal(f.task_id, row.task)
  assert.equal(hash(f.output), row.sourceHash)
  for (const [totals, calls] of [
    [row.compact, row.usage.summary ? [row.usage.summary] : []],
    [row.resume, row.usage.steps],
  ]) {
    assert.equal(
      totals.input,
      calls.reduce((n, t) => n + t.input + t.cache.read + t.cache.write, 0),
    )
    assert.equal(
      totals.cache,
      calls.reduce((n, t) => n + t.cache.read, 0),
    )
  }
  if (row.arm === "context") assert.match(row.index, /Indexed.*chunk/i)
  if (row.arm === "billion") assert.equal(row.block.parts.length, f.history.length)
  let answer
  try {
    answer = JSON.parse(row.answer.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""))
  } catch {
    // An unparsable answer is a failed attempt, not a reason to reprompt.
  }
  const restored = row.arm === "raw" ? f.output : row.tools.map((t) => original(row, t)).join("")
  const opened = restored.includes(f.receipt) && restored.includes(`FAIL ${f.entry_point}:`)
  const receipt = answer?.receipt === f.receipt
  const verdict = await check(task, answer?.completion)
  const code = verdict === "passed"
  const { arm, model, kind, sourceHash, prepareMs, resumeMs, compact, resume } = row
  return {
    arm,
    model,
    task: row.task,
    kind,
    sourceHash,
    verdict,
    code,
    receipt,
    opened,
    success: code && receipt && opened,
    calls: row.tools.length,
    compact: compact.input,
    resume: resume.input,
    input: compact.input + resume.input,
    read: compact.cache + resume.cache,
    output: compact.output + resume.output,
    prepareMs,
    resumeMs,
    totalMs: prepareMs + resumeMs,
  }
}

function summary(rows) {
  const sum = (k) => rows.reduce((n, row) => n + Number(row[k]), 0)
  const times = rows.map((r) => r.totalMs).sort((a, b) => a - b)
  const median = rows.length ? (times[(rows.length - 1) >> 1] + times[rows.length >> 1]) / 2 : null
  return {
    n: rows.length,
    code: sum("code"),
    opened: sum("opened"),
    receipt: sum("receipt"),
    success: sum("success"),
    calls: sum("calls"),
    compact: sum("compact"),
    resume: sum("resume"),
    input: sum("input"),
    read: sum("read"),
    nonCached: sum("input") - sum("read"),
    output: sum("output"),
    median,
  }
}

const tasks = await problems()
const [dir] = process.argv.slice(2)
assert(dir, "Provide the name of a recorded suite or --controls")
const rows = []
for (const i of ids) {
  const task = tasks[i]
  if (dir === "--controls") {
    const [yes, no] = await Promise.all([check(task, task.canonical_solution), check(task, "    return None\n")])
    assert.equal(yes, "passed", task.task_id)
    assert.notEqual(no, "passed", task.task_id)
    console.log(task.task_id, "reference:", yes, "stub:", no)
    continue
  }
  for (const id of models) {
    for (let k = 0; k < arms.length; k += 3) {
      rows.push(
        ...(await Promise.all(
          arms.slice(k, k + 3).map(async (arm) => {
            const row = await Bun.file(join(home, dir, `${i}-${id}-${arm}.json`)).json()
            assert.equal(row.arm, arm)
            assert.equal(row.model, id)
            return grade(row, task)
          }),
        )),
      )
    }
  }
  assert.equal(new Set(rows.filter((r) => r.task === task.task_id).map((r) => r.sourceHash)).size, 1)
}
if (rows.length) {
  const groups = {}
  for (const filter of ["all", ...models, "progress", "samples"]) {
    const selected = rows.filter((r) => filter === "all" || r.model === filter || r.kind === filter)
    groups[filter] = Object.fromEntries(arms.map((arm) => [arm, summary(selected.filter((r) => r.arm === arm))]))
  }
  console.table(groups.all)
  await Bun.write(join(home, dir, "scores.json"), JSON.stringify({ groups, rows }, null, 2))
}
