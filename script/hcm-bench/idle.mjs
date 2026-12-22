// One isolated server per arm. Send the next input to all arms on the default timer event.
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { fixture, home, models, problems, session } from "./fixtures.mjs"
import { launch } from "./server.mjs"

const tasks = await problems()
const controls = process.argv.includes("--controls")
const count = Number(process.argv[2] ?? "16")
assert(count === 16 || count === 48)
const selected = Array.from({ length: count }, (_, i) => fixture(tasks[i * (count === 16 ? 10 : 3) + 1], "idle-four"))
const probes = [selected[0], selected[count / 2 - 1], selected[count - 3]]
function transcript(arm, model, cwd) {
  const input = session(selected[0], model, cwd, arm)
  const tool = input.messages[1]
  const parts = selected.map((item, i) => {
    const message = structuredClone(tool)
    message.id = "msg_" + String(10 + i).padStart(12, "0") + item.receipt.slice(4) + "bf"
    const call = message.content[0]
    call.id = "load_" + i
    call.native = { itemId: "fc_local_" + i }
    call.state.input.command += " " + item.entry_point
    call.state.content[0].text = item.output
    return message
  })
  input.messages.splice(1, 1, ...parts)
  return input
}

function result({ list, ms }) {
  const tail = list.slice(list.findLastIndex((m) => m.type === "user") + 1)
  const steps = tail.filter((m) => m.type === "assistant")
  assert(
    steps.length && !steps.some((m) => m.error) && tail.at(-1)?.type === "idle",
    JSON.stringify({ tail: tail.map((m) => m.type), failure: steps.find((m) => m.error)?.error?.type }),
  )
  const input = steps.reduce((n, m) => n + m.tokens.input + m.tokens.cache.read + m.tokens.cache.write, 0)
  const read = steps.reduce((n, m) => n + m.tokens.cache.read, 0)
  const calls = steps.flatMap((m) => m.content.filter((p) => p.type === "tool").map((p) => p.name))
  const answer = steps
    .at(-1)
    .content.filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("")
  return {
    ms,
    input,
    read,
    calls,
    answer,
    correct: probes.filter((f, i) => answer.match(/RUN-[a-f0-9]{12}/g)?.[i] === f.receipt).length,
    idle: tail.at(-1).time.created,
  }
}

async function compare(id) {
  const root = await mkdtemp(join(home, "paired-"))
  const servers = []
  try {
    const sessions = []
    for (const arm of controls ? ["hcm", "waiting", "raw"] : ["hcm", "raw"]) {
      const dir = join(root, arm)
      const cwd = join(dir, "work")
      await mkdir(cwd, { recursive: true })
      const mode = arm === "waiting" ? "hcm" : arm
      const server = await launch(dir, mode, undefined, arm === "waiting" ? 10 : undefined)
      servers.push(server)
      const source = transcript(mode, { id, providerID: "openai", variant: "low" }, cwd)
      await server.load(source)
      sessions.push({ server, arm, key: source.info.id })
    }
    const active = sessions[0]
    const events = await active.server.updates()
    const first = await Promise.all(
      sessions.map(({ server, key }) =>
        server
          .turn(key, "prompt", { text: "Keep these results for later. Reply only ACK without tools." })
          .then(result),
      ),
    )
    const readFolds = async () => {
      const data = await active.server.folds(active.key)
      return {
        reason: data.decision?.reason,
        counts: Object.fromEntries(
          ["candidate", "prepared", "applied"].map((status) => [
            status,
            data.folds.filter((f) => f.status === status).length,
          ]),
        ),
      }
    }
    const start = await readFolds()
    assert(start.counts.candidate > 0 && !start.counts.applied)
    const at = await events.next()
    const elapsed = at - first[0].idle
    const staged = await readFolds()
    console.log(id, elapsed, start, staged)
    assert(elapsed >= 240000 && staged.counts.prepared === start.counts.candidate)
    const waiting = sessions.find((s) => s.arm === "waiting")
    if (waiting) {
      const before = await waiting.server.folds(waiting.key)
      assert(
        before.folds.some((f) => f.status === "candidate") &&
          before.folds.every((f) => f.status !== "prepared" && f.status !== "applied"),
      )
    }
    const text =
      "Report the original Receipt RUN-... for each of these functions, in order: " +
      probes.map((f) => f.entry_point).join(", ") +
      (controls
        ? ". Return only a JSON list of receipts."
        : ". Use recall_action on the original failure if needed. Return only a JSON list of receipts.")
    const resumed = await Promise.all(
      sessions.map(async ({ server, key, arm }) => {
        const response = await server.turn(key, "prompt", { text })
        try {
          return result(response)
        } catch (error) {
          throw new Error(`${id} ${arm}: ${error.message}`)
        }
      }),
    )
    const end = await readFolds()
    assert.equal(end.counts.applied, staged.counts.prepared)
    const data = {
      id,
      count,
      controls,
      start,
      elapsed,
      staged,
      end,
      expected: probes.map((f) => f.receipt),
      rows: sessions.map(({ arm }, i) => ({ arm, first: first[i], resume: resumed[i] })),
    }
    await Bun.write(join(home, `idle-${count}-${id}${controls ? "-controls" : ""}.json`), JSON.stringify(data, null, 2))
    console.log(JSON.stringify(data))
  } finally {
    await Promise.all(servers.map((server) => server.close()))
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  }
}
const runs = await Promise.allSettled(models.map(compare))
for (const run of runs) if (run.status === "rejected") throw run.reason
