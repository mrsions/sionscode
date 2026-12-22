import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { arms, fixture, hash, home, models, problems, request, session } from "./fixtures.mjs"
import { billion, contextMode, expose } from "./stores.mjs"
import { launch } from "./server.mjs"

function usage(messages) {
  const sum = { input: 0, cache: 0, output: 0 }
  for (const { tokens } of messages) {
    assert(tokens)
    sum.input += tokens.input + tokens.cache.read + tokens.cache.write
    sum.cache += tokens.cache.read
    sum.output += tokens.output
  }
  return sum
}

async function trial(root, task, model, arm, seed) {
  const f = fixture(task, seed)
  const cwd = join(root, "work")
  await mkdir(cwd)
  const store =
    arm === "billion" ? await billion(home, f.history) : arm === "context" ? await contextMode(home, cwd) : null
  let bridge, server
  try {
    bridge = store && expose(store)
    server = await launch(root, arm, bridge)
    const started = Date.now()
    const record = { arm, model: model.id, task: f.task_id, kind: f.kind, seed, sourceHash: hash(f.output) }
    let original = f.output
    if (arm === "context") {
      original = await store.prepare(f.output)
      assert.match(original, /Indexed.*chunk/i)
      record.index = original
    }
    const input = session({ ...f, output: original }, model, cwd, arm)
    await server.load(input)
    let id = input.info.id
    const source = input.messages[1].id
    let compact
    if (arm !== "raw") {
      const { list } = await server.turn(id, "compact", {})
      compact = list.findLast((m) => m.type === "compaction")
      assert(compact?.status === "completed" && !compact.keepID, JSON.stringify(list.at(-2)).slice(-350))
      assert.equal(compact.model.id, model.id)
      assert.equal(!!compact.metadata?.hcm, arm === "hcm")
      if (arm === "hcm") assert(compact.metadata.hcm.sources.includes(source))
      record.summary = compact.summary
      if (arm === "billion") {
        const { text, ...evidence } = store.prepare(compact.summary)
        const projected = session(f, model, cwd, arm, { ...compact, summary: text })
        record.block = evidence
        record.summary = text
        await server.load(projected)
        id = projected.info.id
      }
    }
    record.compact = usage(compact ? [compact] : [])
    record.prepareMs = Date.now() - started
    const text = request(arm, source, f.entry_point)
    const { list, ms } = await server.turn(id, "prompt", { text })
    const end = list.slice(list.findLastIndex((m) => m.type === "user" && m.text === text) + 1)
    const steps = end.filter((m) => m.type === "assistant")
    assert(end.length < list.length && steps.length && end.at(-1).type === "idle")
    assert(steps.every((m) => m.model.id === model.id && m.model.providerID === model.providerID))
    assert(!steps.some((m) => m.error), JSON.stringify(steps.find((m) => m.error)?.error ?? {}).slice(0, 300))
    record.resumeMs = ms
    record.resume = usage(steps)
    record.usage = { summary: compact?.tokens, steps: steps.map((step) => step.tokens) }
    record.sourceID = source
    record.tools = steps
      .flatMap((m) => m.content)
      .filter((p) => p.type === "tool")
      .map(({ name, state }) => ({
        name,
        input: state.input,
        status: state.status,
        result: state.content?.map((c) => c.text).join("\n") ?? state.error?.message,
      }))
    record.answer = steps
      .at(-1)
      .content.filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("\n")
    return record
  } finally {
    await server?.close()
    bridge?.close()
    await store?.close?.()
  }
}

export async function run(output, i, id, arm, seed) {
  assert(arms.includes(arm) && models.includes(id))
  const task = (await problems())[i]
  assert.equal(task.task_id, `HumanEval/${i}`)
  const path = join(home, output, `${i}-${id}-${arm}.json`)
  if (await Bun.file(path).exists()) throw Error("Refusing to overwrite " + path)
  const root = await mkdtemp(join(home, "run-"))
  try {
    const record = await trial(root, task, { id, providerID: "openai", variant: "low" }, arm, seed)
    await Bun.write(path, JSON.stringify(record, null, 2))
    return [
      i,
      id,
      arm,
      record.tools.map((t) => t.name + (t.status === "completed" ? "" : "!")),
      record.resume.input,
      record.resumeMs,
    ]
  } finally {
    await rm(root, { force: true, recursive: true, maxRetries: 4 })
  }
}
if (import.meta.main) {
  const [output, i, id, arm, seed] = process.argv.slice(2)
  console.log(JSON.stringify(await run(output, Number(i), id, arm, seed)))
}
