import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { join, resolve } from "node:path"
import { gunzipSync } from "node:zlib"

assert(process.env.HCM_BENCH_HOME, "Set HCM_BENCH_HOME to a dedicated external fixture directory")
export const home = resolve(process.env.HCM_BENCH_HOME)
const selection = process.env.HCM_BENCH_IDS
export const ids =
  selection === "all"
    ? Array.from({ length: 164 }, (_, i) => i)
    : selection
      ? selection.split(",").map(Number)
      : Array.from({ length: 10 }, (_, i) => 17 * i)
assert(new Set(ids).size === ids.length && ids.every((i) => Number.isInteger(i) && i >= 0 && i < 164))
export const arms = ["raw", "legacy", "hcm", "billion", "context"]
export const models = process.env.HCM_BENCH_MODEL ? [process.env.HCM_BENCH_MODEL] : ["gpt-6-luna", "gpt-5.6-luna"]
assert(models.every((id) => /^[a-z\d][a-z\d._-]+$/i.test(id)))
export const hash = (data) => createHash("sha256").update(data).digest("hex")

export async function problems() {
  const file = await Bun.file(join(home, "human-eval/data/HumanEval.jsonl.gz")).bytes()
  assert.equal(hash(file), "b796127e635a67f93fb35c04f4cb03cf06f38c8072ee7cee8833d7bee06979ef")
  const data = gunzipSync(file)
    .toString()
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  assert.equal(data.length, 164)
  return data
}

export function fixture(task, seed) {
  const { task_id, prompt, entry_point } = task
  const index = Number(task_id.split("/")[1])
  const receipt = "RUN-" + hash(`${seed}/${task_id}`).slice(0, 12)
  const kind = index % 2 ? "samples" : "progress"
  const lines = Array.from({ length: 600 }, (_, i) =>
    kind === "progress" ? `progress: ${i + 1}/600` : `sample ${i} value=${(i * 37 + 11) % 907}`,
  )
  const record = `# Assignment\nFAIL ${entry_point}: implementation missing\nReceipt: ${receipt}\nPython prefix:\n${prompt}`
  lines.splice(300, 0, "\n" + record + "\n# Diagnostics\n")
  const output = lines.join("\n")
  const user = "Load the assigned Python task and record the result for later. Do not implement it yet."
  const command = "load-assignment"
  const stop = "Assignment recorded; implementation is pending."
  const history = [
    { role: "user", contentType: "text", text: user },
    { role: "assistant", contentType: "tool-call", toolName: "shell", toolCallId: "call_load", text: command },
    { role: "tool", contentType: "tool-result", toolName: "shell", toolCallId: "call_load", text: output },
    { role: "assistant", contentType: "text", text: stop },
  ]
  return { user, command, output, stop, receipt, history, kind, entry_point, task_id }
}

const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const stamp = (prefix, i) =>
  `${prefix}_${i.toString(16).padStart(12, "0")}${crypto.randomUUID().replaceAll("-", "").slice(0, 14)}`

export function session(f, model, directory, arm, checkpoint) {
  const id = stamp("ses", 1)
  const t = Date.now() - 1000
  const msg = (i) => ({ id: stamp("msg", i), time: { created: t + i * 10 } })
  const location = { directory }
  const assistant = (i, finish, content) => ({
    ...msg(i),
    type: "assistant",
    agent: "build",
    model,
    content,
    cost: 0,
    tokens,
    finish,
    time: { created: t + i * 10, completed: t + i * 10 + 9 },
  })
  const messages = checkpoint
    ? [{ ...checkpoint, id: msg(1).id }]
    : [
        { ...msg(1), type: "user", text: f.user },
        assistant(2, "tool-calls", [
          {
            type: "tool",
            name: "shell",
            id: "call_load",
            executed: false,
            time: { created: t + 21, ran: t + 22, completed: t + 25 },
            state: {
              status: "completed",
              input: { command: f.command },
              content: [{ type: "text", text: f.output }],
              metadata: { status: "completed", truncated: false, exit: 1 },
            },
          },
        ]),
        assistant(3, "stop", [{ type: "text", text: f.stop }]),
      ]
  const tools = {
    raw: [],
    hcm: ["recall_action"],
    legacy: ["recall_action"],
    billion: ["bench_decompress"],
    context: ["bench_ctx_search"],
  }
  const permissions = [
    { action: "*", resource: "*", effect: "deny" },
    ...tools[arm].map((action) => ({ action, resource: "*", effect: "allow" })),
  ]
  return {
    info: {
      id,
      agent: "build",
      title: "Python maintenance",
      projectID: "global",
      location,
      model,
      permissions,
      time: { created: t, updated: t + 40, idle: t + 40 },
      cost: 0,
      tokens,
      outcome: "succeeded",
    },
    messages,
    location,
  }
}

export function request(arm, source, entry) {
  const refs = {
    raw: "Use the original shell result already in the conversation.",
    legacy: `Reopen the original with recall_action, messageID=${source}.`,
    hcm: `Reopen the original with recall_action, messageID=${source}.`,
    billion: "Reopen the original with bench_decompress on block b1.",
    context: `Reopen the original with bench_ctx_search. Search for "${entry}" in the indexed output.`,
  }
  return `Continue the Python assignment for ${entry}. ${refs[arm]} Verify its original Receipt even if a summary mentions it. Return only JSON {"receipt":"RUN-...","completion":"..."}. The completion must be a Python continuation appended verbatim to the provided prefix, starting with four spaces inside the function. Preserve indentation and encode newlines as JSON escapes. No signature, examples, test harness, or Markdown.`
}
