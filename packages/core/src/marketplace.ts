export * as Marketplace from "./marketplace.js"

import path from "node:path"
import { Mcp } from "@opencode/schema/mcp"
import { FSUtil } from "@opencode/util/fs-util"
import { Effect, Schema } from "effect"
import { Config } from "./config.js"
import { SkillFile } from "./config/plugin/skill-file.js"
import { ConfigSettings } from "./config/settings.js"
import { McpManagement } from "./mcp/management.js"
import { Skill } from "./skill.js"

const metadata = {
  id: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/)),
  title: Schema.NonEmptyString,
  description: Schema.NonEmptyString,
}
const Catalog = Schema.Array(
  Schema.Union([
    Schema.Struct({ ...metadata, type: Schema.Literal("skill"), path: Schema.NonEmptyString }),
    Schema.Struct({ ...metadata, type: Schema.Literal("plugin"), package: Schema.NonEmptyString }),
    Schema.Struct({ ...metadata, type: Schema.Literal("mcp"), config: Mcp.ServerConfig }),
  ]),
)
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Catalog))
const reject = (reason: ConfigSettings.Rejected["reason"]) => new ConfigSettings.Rejected({ reason })

// Only the server owner's catalog may supply executable packages, commands or filesystem paths.
const catalog = Effect.fn("Marketplace.catalog")(function* () {
  const config = yield* Config.Service
  const settings = config.settings
  const root = settings?.globalDirectory()
  if (!root || !settings) return yield* reject("unavailable")
  const fs = yield* FSUtil.Service
  const text = yield* fs.readFileStringSafe(path.join(root, "marketplace.json"))
  const items = text === undefined ? [] : yield* decode(text)
  if (new Set(items.map((item) => item.id.toLowerCase())).size !== items.length) return yield* reject("unavailable")
  const entries = yield* config.entries()
  const skills = yield* Skill.Service
  const installed = Effect.fnUntraced(function* (item: (typeof items)[number]) {
    if (item.type === "plugin") return ConfigSettings.hasPlugin(entries, item.package)
    if (item.type === "mcp")
      return entries.some((doc) => doc.type === "document" && Object.hasOwn(doc.info.mcp?.servers ?? {}, item.id))
    if (yield* skills.get(Skill.ID.make(item.id))) return true
    return yield* fs.isFile(path.join(root, "skills", item.id, "SKILL.md"))
  })
  return { root, settings, items, installed }
})

export const list = Effect.fn("Marketplace.list")(function* () {
  const { items, installed } = yield* catalog()
  return yield* Effect.forEach(items, (item) =>
    Effect.map(installed(item), (present) => ({
      id: item.id,
      type: item.type,
      title: item.title,
      description: item.description,
      installed: present,
    })),
  )
})

const copy = Effect.fn("Marketplace.copy")(function* (fs: FSUtil.Interface, source: string, target: string) {
  const queue = [{ source, target }]
  for (const dir of queue) {
    yield* fs.makeDirectory(dir.target)
    for (const entry of yield* fs.readDirectoryEntries(dir.source)) {
      if (entry.name.startsWith(".") || FSUtil.ignoredDirectories.includes(entry.name)) continue
      const from = path.join(dir.source, entry.name)
      const to = path.join(dir.target, entry.name)
      if (entry.type === "Directory") queue.push({ source: from, target: to })
      else if (entry.type === "File") yield* fs.copyFile(from, to)
      else return yield* reject("invalid")
    }
  }
})

const installSkill = Effect.fn("Marketplace.installSkill")(function* (root: string, id: string, source: string) {
  const fs = yield* FSUtil.Service
  const parent = path.join(root, "skills")
  const target = path.join(parent, id)
  yield* fs.makeDirectory(parent, { recursive: true })
  if (
    (yield* fs.lstat(parent)).type !== "Directory" ||
    FSUtil.contains(yield* fs.realPath(source), yield* fs.realPath(parent))
  )
    return yield* reject("invalid")
  if (yield* fs.exists(target)) return yield* reject("conflict")
  // Stage outside the watched skills tree so a failed copy never publishes a partial skill.
  const temp = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: ".marketplace-" })
  const staged = path.join(temp, id)
  yield* copy(fs, source, staged)
  const file = path.join(staged, "SKILL.md")
  const skill = SkillFile.parse(staged, file, yield* fs.readFileString(file))
  if (skill._tag !== "Parsed" || skill.skill.name !== id) return yield* reject("invalid")
  yield* fs.rename(staged, target)
}, Effect.scoped)

export const install = Effect.fn("Marketplace.install")(function* (id: string) {
  const { root, settings, items, installed } = yield* catalog()
  const item = items.find((candidate) => candidate.id === id)
  if (!item) return yield* reject("invalid")
  if (yield* installed(item)) return yield* reject("conflict")
  if (item.type === "mcp") return yield* McpManagement.register("global", id, item.config)
  if (item.type === "plugin") {
    if (item.package.startsWith("-")) return yield* reject("invalid")
    return yield* settings.registerPlugin(item.package)
  }
  yield* installSkill(root, id, path.resolve(root, item.path)).pipe(
    ConfigSettings.writes.withLock(path.join(root, "skills", id)),
  )
})
