import { Flock } from "@opencode/util/flock"
import { isRecord } from "@opencode/util/record"
import path from "node:path"
import { readJson, writeJson } from "./files"

const command = "scode codex2scode hook"
const events = { UserPromptSubmit: 60, Stop: 360, Interrupt: 3, SessionEnd: 3 }

export function configure(home: string, install: boolean) {
  const file = path.join(home, "hooks.json")
  return Flock.withLock(
    "codex2scode-hooks",
    async () => {
      const existing = await readJson(file)
      if (existing === undefined && !install) return
      const config = existing === undefined ? {} : existing
      if (!isRecord(config)) throw new Error(`Invalid Codex hook configuration: ${file}`)
      if (!install && config.hooks === undefined) return
      const before = JSON.stringify(config)
      const hooks: unknown = config.hooks ?? {}
      if (!isRecord(hooks)) throw new Error(`Invalid Codex hooks: ${file}`)
      config.hooks = hooks
      for (const [name, timeout] of Object.entries(events)) {
        const groups: unknown = hooks[name] ?? []
        if (!Array.isArray(groups)) throw new Error(`Invalid Codex hook group: ${name}`)
        const remaining = groups.flatMap((group: unknown) => {
          if (!isRecord(group) || !Array.isArray(group.hooks)) return [group]
          const kept = group.hooks.filter(
            (hook: unknown) => !(isRecord(hook) && hook.type === "command" && hook.command === command),
          )
          if (kept.length === group.hooks.length) return [group]
          return kept.length ? [{ ...group, hooks: kept }] : []
        })
        if (install) remaining.push({ hooks: [{ type: "command", command, timeout }] })
        if (remaining.length) hooks[name] = remaining
        else delete hooks[name]
      }
      if (before !== JSON.stringify(config)) await writeJson(file, config)
    },
    { dir: path.join(home, ".codex2scode-locks") },
  )
}
