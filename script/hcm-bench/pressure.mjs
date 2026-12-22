// Import exactly the same million-token history, and let the real primary request
// hit its model's ceiling. No manual compaction or answer feedback between turns.
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { toLLMMessages } from "../../packages/core/src/session/runner/to-llm-message.ts"
import { check } from "./check.mjs"
import { fixture, hash, home, models, problems, session } from "./fixtures.mjs"
import { launch } from "./server.mjs"

const { before, report } = await Bun.file(join(home, "million.json")).json()
const messages = await Bun.file(join(home, "million-session.json")).json()
const tasks = await problems()
const indexes = [0, 40, 81, 122, 163]
const names = indexes.map((i) => tasks[i].entry_point)
const original = (i) => fixture(tasks[i], "one-million")
assert.equal(report.at(-1).rawTokens, 1_000_000)

async function test(id) {
  const model = { providerID: "openai", id, variant: "low" }
  const root = await mkdtemp(join(home, "pressure-"))
  const cwd = join(root, "work")
  await mkdir(cwd)
  const server = await launch(root, "hcm")
  try {
    const data = session(original(0), model, cwd, "hcm")
    // Match the source model so the Responses adapter keeps the same local item IDs.
    data.messages = messages.map((m) => (m.type === "assistant" ? { ...m, model } : m))
    assert.equal(hash(JSON.stringify(toLLMMessages(data.messages, model))), before)
    await server.load(data)
    const key = data.info.id
    async function ask(text) {
      const { list, ms } = await server.turn(key, "prompt", { text })
      const tail = list.slice(list.findLastIndex((m) => m.type === "user") + 1)
      const steps = tail.filter((m) => m.type === "assistant")
      assert(
        tail.at(-1)?.type === "idle" && steps.length && steps.every((m) => m.model.id === id && !m.error),
        JSON.stringify(steps.at(-1)?.error),
      )
      const tools = steps.flatMap((m) => m.content.filter((c) => c.type === "tool"))
      const answer = steps
        .at(-1)
        .content.filter((c) => c.type === "text")
        .map((c) => c.text)
        .join("")
      const calls = steps.map((m) => m.tokens)
      const input = calls.reduce((n, t) => n + t.input + t.cache.read + t.cache.write, 0)
      return {
        ms,
        input,
        calls,
        answer,
        tools: tools.map((c) => ({ name: c.name, input: c.state.input, output: c.state.content?.[0]?.text })),
      }
    }
    const probe = await ask(
      "Return the original Receipt (RUN-...) for each of these failed Python assignments in order: " +
        names.join(", ") +
        ". Only return a JSON array of strings.",
    )
    const state = await server.folds(key)
    const applied = state.folds.filter((f) => f.status === "applied").length
    assert(applied > 0)
    const expected = indexes.map((i) => original(i).receipt)
    const matches = expected.filter((r, i) => probe.answer.match(/RUN-[a-f0-9]+/g)?.[i] === r).length
    const coding = []
    for (const i of [0, 81]) {
      const task = tasks[i]
      const f = original(i)
      const row = await ask(
        `Implement ${f.entry_point}. Read the original assignment with recall_action first. Reply only with JSON {"receipt":"RUN-...","completion":"..."} where completion is an indented Python function body to append to the original prefix, with no def line or fences.`,
      )
      const source = messages[i * 3 + 1].id
      const opened = row.tools.some(
        (t) =>
          t.name === "recall_action" &&
          t.input.messageID === source &&
          t.output?.includes(f.receipt) &&
          t.output.includes("FAIL " + f.entry_point + ":"),
      )
      let answer
      try {
        answer = JSON.parse(row.answer.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""))
      } catch {}
      const verdict = await check(task, answer?.completion)
      coding.push({ task: task.task_id, source, opened, verdict, receipt: answer?.receipt === f.receipt, ...row })
    }
    const result = { id, before, applied, names, expected, matches, probe, coding }
    await Bun.write(join(home, `pressure-${id}.json`), JSON.stringify(result, null, 2))
    console.log(id, {
      applied,
      matches,
      first: probe.calls[0],
      coding: coding.map(({ task, opened, receipt, verdict, input }) => ({ task, opened, receipt, verdict, input })),
    })
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  }
}

const runs = await Promise.allSettled(models.map(test))
for (const run of runs) if (run.status === "rejected") throw run.reason
