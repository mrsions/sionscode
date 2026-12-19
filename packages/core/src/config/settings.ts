export * as ConfigSettings from "./settings.js"

import path from "node:path"
import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { Effect, Equal, Option, Schema } from "effect"
import {
  applyEdits,
  findNodeAtLocation,
  getNodeValue,
  modify,
  parseTree,
  type Node,
  type ParseError,
} from "jsonc-parser"
import { Config } from "@opencode/schema/config"
import type { Mcp } from "@opencode/schema/mcp"
import { Settings } from "@opencode/schema/settings"
import { FSUtil } from "@opencode/util/fs-util"
import { isRecord } from "@opencode/util/record"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { ManagedPolicy } from "../managed-policy.js"
import { PermissionPolicy } from "../permission/policy.js"
import { Global } from "@opencode/util/global"
import { ConfigDiscovery } from "./discovery.js"
import { SettingsCatalog } from "./settings-catalog.js"

export class Rejected extends Schema.TaggedError<Rejected>()("SettingsRejected", {
  reason: Schema.Literals(["conflict", "invalid", "unavailable"]),
}) {}

// The same global document can be open in several Locations, including the old shell/title editor.
export const writes = KeyedMutex.makeUnsafe<string>()
const aliases: Record<string, string> = {
  snapshots: "snapshot",
  "media.image.auto_resize": "attachment",
  "media.image.max_width": "attachment",
  "media.image.max_height": "attachment",
  "media.image.max_base64_bytes": "attachment",
  "mcp.timeout.catalog": "experimental.mcp_timeout",
  "mcp.timeout.execution": "experimental.mcp_timeout",
  "compaction.keep.tokens": "compaction.preserve_recent_tokens",
  "compaction.buffer": "compaction.reserved",
}
const digest = (text: string) => createHash("sha256").update(text).digest("hex")
const reject = (reason: Rejected["reason"]) => new Rejected({ reason })

function at(value: unknown, key: string) {
  return parts(key).reduce<unknown>(
    (parent, name) => (isRecord(parent) && Object.hasOwn(parent, name) ? parent[name] : undefined),
    value,
  )
}

function parts(key: string) {
  const member = Settings.referenceName(key)
  return member === undefined ? key.split(".") : ["references", member]
}

function ambiguous(root: Node, names: string[]) {
  let node: Node | undefined = root
  for (const name of names) {
    if (!node) return false
    if (node.type !== "object") return true
    const properties: Node[] = (node.children ?? []).filter((property) => property.children?.[0]?.value === name)
    if (properties.length > 1) return true
    node = properties[0]?.children?.[1]
  }
  return false
}

function inspectText(text: string, id: string, filepath: string, exists: boolean, linked: boolean, requested?: string) {
  const errors: ParseError[] = []
  const root = parseTree(text, errors, { allowTrailingComma: true })
  const status = linked ? "linked" : !root || errors.length || root.type !== "object" ? "invalid" : "ready"
  const values: Record<string, Schema.Json> = {}
  const hidden: string[] = []
  if (root && status === "ready") {
    const keys = new Set(SettingsCatalog.editable.keys())
    for (const name of ["references", "reference"]) {
      const record = findNodeAtLocation(root, [name])
      if (record?.type !== "object") continue
      for (const property of record.children ?? []) {
        const alias: string = property.children![0].value
        const key = Settings.referenceKey(alias)
        if (key) keys.add(key)
      }
    }
    if (requested) keys.add(requested)
    for (const key of keys) {
      const editor = SettingsCatalog.editor(key) ?? SettingsCatalog.labEditor(key)
      if (!editor) continue
      const names = parts(key)
      const member = Settings.referenceName(key)
      const node = findNodeAtLocation(root, names)
      if (
        ambiguous(root, names) ||
        ((member !== undefined || key === "warming" || key === "catalog.mcp_notes") &&
          node?.type === "object" &&
          node.children?.some((child) => ambiguous(root, [...names, child.children![0].value]))) ||
        (member !== undefined && findNodeAtLocation(root, ["reference", member])) ||
        (aliases[key] && findNodeAtLocation(root, aliases[key].split("."))) ||
        (key.startsWith("mcp.timeout.") && findNodeAtLocation(root, ["mcp", "timeout", "type"]))
      ) {
        hidden.push(key)
        continue
      }
      if (!node) continue
      const value: Schema.Json = getNodeValue(node)
      if (/\{(?:env|file):/.test(JSON.stringify(value)) || Option.isNone(editor.decode(value))) {
        hidden.push(key)
        continue
      }
      values[key] = value
    }
  }
  return new Settings.Target({
    id,
    path: filepath,
    revision: digest((exists ? "file:" : "absent:") + text),
    status,
    errorOffset: errors[0]?.offset,
    values,
    hidden,
  })
}

function matchesPlugin(value: unknown, target: string) {
  const spec = isRecord(value) ? value.package : value
  if (typeof spec !== "string") return false
  const name = (pkg: string) => pkg.replace(/(?!^)@[^/]+$/, "")
  return name(spec) === name(target)
}

export function hasPlugin(entries: readonly Config.Entry[], target: string) {
  return entries.some((entry) =>
    entry.type === "document" && entry.info.plugins?.some((plugin) => matchesPlugin(plugin, target)))
}

export function make(input: {
  fs: FSUtil.Interface
  home: string
  project: string
  personal?: string
  sources: () => ConfigDiscovery.Sources
  entries: () => readonly Config.Entry[]
  fileDocuments: WeakSet<Config.Document>
  reload: () => Effect.Effect<void>
}) {
  const fs = input.fs
  const stat = (file: string) =>
    fs.lstat(file).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    )

  const read = Effect.fnUntraced(function* (scope: Settings.Scope, key?: string) {
    const sources = input.sources()
    const project = input.project
    const direct = sources.direct.filter((file) => path.dirname(file) === project)
    const nested = sources.project.filter((root) => path.dirname(root.path) === project && root.path !== input.personal)
    const personal = sources.project.find((root) => root.path === input.personal)?.path
    const base = scope === "global" ? sources.global : scope === "personal" ? personal : project
    if (!base || (scope === "project" && !direct.length)) return
    // Reserved global/managed locations cannot be selected as a project to bypass the source scope.
    if (
      scope === "project" &&
      [sources.global, sources.system?.path].some((dir) => dir && FSUtil.contains(dir, project))
    )
      return
    const names = scope === "global" ? Global.configNames : ConfigDiscovery.names
    const candidates =
      scope === "project"
        ? [...direct, ...nested.flatMap((root) => names.map((name) => path.join(root.path, name)))]
        : names.map((name) => path.join(base, name))
    const found = yield* Effect.forEach(candidates, (file) => stat(file).pipe(Effect.map((info) => ({ file, info }))))
    const selected = found.findLast((candidate) => candidate.info)
    const file = selected?.file ?? path.join(base, names.at(-1)!)
    if (!candidates.includes(file)) return
    // lstat the parent even for an absent file: writing through a linked config dir is not a project edit.
    const parent = path.dirname(file)
    const linked = !!(
      (scope === "project" && (yield* fs.resolve(project)) !== path.resolve(project)) ||
      (scope === "personal" &&
        sources.global &&
        (yield* fs.resolve(sources.global)) !== path.resolve(sources.global)) ||
      (scope === "personal" && (yield* stat(path.dirname(base)))?.type === "SymbolicLink") ||
      (yield* stat(parent))?.type === "SymbolicLink" ||
      (selected?.info && selected.info.type !== "File")
    )
    const text = selected && !linked ? yield* fs.readFileString(file) : "{}\n"
    const target = inspectText(text, digest(scope + "\0" + file), file, !!selected, linked, key)
    return { target, text, mode: selected?.info?.mode }
  })

  const sourceKind = (doc: Config.Document, config: ConfigDiscovery.Sources): Settings.Source["kind"] => {
    if (!doc.path) return "injected"
    if (doc.path === config.preferences || (config.system && FSUtil.contains(config.system.path, doc.path)))
      return "managed"
    const dir = path.dirname(doc.path)
    if (dir === input.personal) return "personal"
    if (doc.path === config.explicit) return "explicit"
    if (dir === config.global) return "global"
    return "project"
  }

  function checkRule(example: Settings.RuleExample, options?: PermissionPolicy.EvaluateOptions) {
    const entries = input.entries()
    const config = input.sources()
    const origin = (doc: Config.Document, index: number) => ({
      kind: sourceKind(doc, config),
      path: doc.path,
      ordinal: index + 1,
    })
    if (example.type === "policy") {
      const statements = ManagedPolicy.mapStatements(entries, (policy, doc, index) => ({
        ...policy,
        origin: origin(doc, index),
      }))
      const separator = example.resource.indexOf(":")
      const tool = ["tool.use", "experimental.tool.auto", "experimental.permission.save"].includes(example.action)
      const ignoreCase =
        tool &&
        separator > 0 &&
        PermissionPolicy.ignoresCase(
          example.resource.slice(0, separator),
          example.resource.slice(separator + 1),
          options,
        )
      const rule = ManagedPolicy.match(statements, example.action, example.resource, { ignoreCase })
      return new Settings.RuleResult({ effect: rule?.effect ?? "allow", match: rule?.origin })
    }
    // Preview just the top-level rules applied to agents, excluding agent/session overrides, grants and hooks.
    const rules = entries.flatMap((entry) =>
      entry.type === "document"
        ? PermissionPolicy.expandPermissions(entry.info.permissions ?? [], input.home).map((rule, index) => ({
            ...rule,
            origin: origin(entry, index),
          }))
        : [],
    )
    const decision = PermissionPolicy.evaluate(
      PermissionPolicy.fromRules(rules),
      example.action,
      example.resource,
      options,
    )
    return new Settings.RuleResult({ effect: decision.effect, match: rules.find((rule) => rule === decision)?.origin })
  }

  function originIndices(key: string, docs: readonly Config.Document[]) {
    // These consumers select the whole enclosing object, even when it lacks the individual setting.
    const parent = key.startsWith("tool_output.")
      ? "tool_output"
      : key === "experimental.subagent_depth"
        ? "experimental"
        : key.endsWith("_generate.model")
          ? key.slice(0, -".model".length)
          : undefined
    if (parent) {
      const winner = docs.findLastIndex((doc) => at(doc.info, parent) !== undefined)
      return winner === -1 ? [] : [winner]
    }
    const matches = docs.flatMap((doc, index) => (at(doc.info, key) === undefined ? [] : [index]))
    return key === "watcher.ignore" ? matches : matches.slice(-1)
  }

  const inspect = Effect.fn("ConfigSettings.inspect")(function* (scope: Settings.Scope) {
    const source = yield* read(scope)
    const docs = input.entries().filter((entry) => entry.type === "document")
    const config = input.sources()
    const sources = docs.map(
      (doc, index) =>
        new Settings.Source({
          id: String(index),
          path: doc.path,
          kind: sourceKind(doc, config),
          keys: SettingsCatalog.declared(doc.info),
        }),
    )
    const local = yield* Effect.forEach(
      docs,
      (doc) =>
        Effect.gen(function* () {
          if (!doc.path || !input.fileDocuments.has(doc)) return
          if (doc.path === source?.target.path) return source.target
          const text = yield* fs.readFileStringSafe(doc.path)
          if (text !== undefined) return inspectText(text, "", doc.path, true, false)
        }),
      { concurrency: 4 },
    )
    const effective: Record<string, Schema.Json> = {}
    const origins: Record<string, string[]> = {}
    const locked: string[] = []
    const keys = new Set(SettingsCatalog.editable.keys())
    for (const file of [...local, source?.target]) {
      if (!file) continue
      for (const key of [...Object.keys(file.values), ...file.hidden]) keys.add(key)
    }
    for (const key of keys) {
      const field = SettingsCatalog.editor(key)
      if (!field) continue
      const indices = originIndices(key, docs)
      origins[key] = indices.map(String)
      if (key !== "watcher.ignore" && indices.some((i) => sources[i].kind === "managed")) locked.push(key)
      if (!indices.length) continue
      // A raw literal must also decode to the currently loaded value. Never serialize doc.info:
      // it can contain expanded file/env secrets, or a newer on-disk edit may still be waiting for reload.
      const literals = indices.flatMap((i) => {
        const raw = local[i]?.values[key]
        if (raw === undefined) return []
        const parsed = field.decode(raw)
        const loaded = at(docs[i].info, key)
        // The local-only editor decodes a Struct whereas the runtime decodes ConfigReference.Local (a class).
        const value = Settings.referenceName(key) !== undefined && isRecord(loaded) ? { ...loaded } : loaded
        return Option.isSome(parsed) && isDeepStrictEqual(parsed.value, value) ? [raw] : []
      })
      if (literals.length === indices.length) {
        effective[key] = key === "watcher.ignore" ? literals.flat() : literals[literals.length - 1]
      } else if (indices.every((i) => at(docs[i].info, key) === undefined) && field.defaultValue !== undefined) {
        effective[key] = field.defaultValue
      }
    }
    return new Settings.Inspection({
      scope,
      personalAvailable: scope !== "global" && config.project.some((source) => source.path === input.personal),
      referenceNames: Array.from(keys).flatMap((key) => {
        const name = Settings.referenceName(key)
        return name === undefined ? [] : [name]
      }),
      target: source?.target,
      sources,
      origins,
      effective,
      locked,
    })
  })

  const prepare = Effect.fnUntraced(function* (change: Settings.Change, lab = false) {
    const source = yield* read(change.scope, change.key)
    if (!source || source.target.id !== change.source || source.target.revision !== change.revision)
      return yield* reject("conflict")
    const target = source.target
    const editor = lab ? SettingsCatalog.labEditor(change.key) : SettingsCatalog.editor(change.key)
    if (!editor || target.status !== "ready" || target.hidden.includes(change.key)) return yield* reject("unavailable")
    const docs = input.entries().filter((entry) => entry.type === "document")
    if (
      change.key !== "watcher.ignore" &&
      originIndices(change.key, docs).some((i) => sourceKind(docs[i], input.sources()) === "managed")
    )
      return yield* reject("unavailable")
    if (change.value === null && Settings.referenceName(change.key) !== undefined) {
      // Clearing a local entry can activate an inherited Git checkout. That requires the Git editor's trust flow.
      const inherited = docs
        .filter((doc) => doc.path !== target.path)
        .findLast((doc) => at(doc.info, change.key) !== undefined)
      if (inherited && Option.isNone(editor.decode(at(inherited.info, change.key)))) return yield* reject("unavailable")
    }
    if (change.value !== null) {
      if (/\{(?:env|file):/.test(JSON.stringify(change.value)) || Option.isNone(editor.decode(change.value)))
        return yield* reject("invalid")
      if (change.key === "timezone") {
        const valid = yield* Effect.try(() => new Intl.DateTimeFormat("en", { timeZone: String(change.value) })).pipe(
          Effect.option,
        )
        if (Option.isNone(valid)) return yield* reject("invalid")
      }
    }
    const before = target.values[change.key] ?? null
    const preview = new Settings.Preview({
      path: target.path,
      before,
      after: change.value,
      changed: !Equal.equals(before, change.value),
    })
    return { ...source, preview }
  })

  const replace = Effect.fnUntraced(function* (
    scope: Settings.Scope,
    source: NonNullable<Effect.Success<ReturnType<typeof read>>>,
    updated: string,
  ) {
    const file = source.target.path
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    const tmp = yield* fs.makeTempFileScoped({
      directory: path.dirname(file),
      prefix: ".settings-",
      suffix: ".tmp",
    })
    yield* fs.writeFileString(tmp, updated)
    yield* fs.chmod(tmp, source.mode === undefined ? 0o600 : source.mode & 0o777)
    // External editors don't take our lock. Recheck after the potentially slow temp write.
    const current = yield* read(scope)
    if (
      current?.target.id !== source.target.id ||
      current.target.revision !== source.target.revision ||
      current.target.status !== "ready"
    )
      return yield* reject("conflict")
    yield* fs.rename(tmp, file)
  })

  const register = Effect.fn("ConfigSettings.register")(function* (
    scope: "global" | "project",
    entry: { type: "mcp"; name: string; server: Mcp.ServerConfig } | { type: "plugin"; target: string },
  ) {
    const initial = yield* read(scope)
    if (!initial) return yield* reject("unavailable")
    yield* Effect.scoped(Effect.gen(function* () {
      const source = yield* read(scope)
      if (!source || source.target.id !== initial.target.id || source.target.status !== "ready")
        return yield* reject("unavailable")
      const root = parseTree(source.text, [], { allowTrailingComma: true })
      if (!root) return yield* reject("unavailable")
      const formattingOptions = { insertSpaces: true, tabSize: 2, eol: source.text.includes("\r\n") ? "\r\n" : "\n" }
      if (entry.type === "plugin") {
        const plugins = findNodeAtLocation(root, ["plugins"])
        if (ambiguous(root, ["plugins"]) || (plugins && plugins.type !== "array")) return yield* reject("unavailable")
        if (plugins?.children?.some((node) => matchesPlugin(getNodeValue(node), entry.target)) ||
            hasPlugin(input.entries(), entry.target)) return yield* reject("conflict")
        const updated = applyEdits(source.text, modify(source.text, ["plugins", -1], entry.target, { formattingOptions }))
        return yield* replace(scope, source, updated)
      }
      const { name, server } = entry
      const names = ["mcp", "servers", name]
      if (ambiguous(root, names) || findNodeAtLocation(root, ["mcp", "servers", "type"])?.type === "string" ||
        findNodeAtLocation(root, ["mcp", "servers", "enabled"])?.type === "boolean")
        return yield* reject("unavailable")
      // `servers` and `timeout` are native container keys as well as legal server names.
      const legacy = name !== "servers" && name !== "timeout" && findNodeAtLocation(root, ["mcp", name])
      if (findNodeAtLocation(root, names) || legacy ||
        input.entries().some((doc) => doc.type === "document" && Object.hasOwn(doc.info.mcp?.servers ?? {}, name)))
        return yield* reject("conflict")
      const updated = applyEdits(source.text, modify(source.text, names, server, { formattingOptions }))
      yield* replace(scope, source, updated)
    })).pipe(writes.withLock(initial.target.path))
    yield* input.reload()
  })

  const apply = Effect.fn("ConfigSettings.apply")(function* (change: Settings.Change, lab = false) {
    const initial = yield* read(change.scope)
    if (!initial || initial.target.id !== change.source) return yield* reject("conflict")
    const changed = yield* Effect.scoped(
      Effect.gen(function* () {
        const source = yield* prepare(change, lab)
        if (!source.preview.changed) return false
        yield* replace(change.scope, source, patchText(source.text, change.key, change.value))
        return true
      }),
    ).pipe(writes.withLock(initial.target.path))
    const reloaded =
      !changed ||
      (yield* input.reload().pipe(
        Effect.as(true),
        Effect.catchCause(() => Effect.succeed(false)),
      ))
    return new Settings.Saved({ reloaded, inspection: yield* inspect(change.scope) })
  })
  return {
    inspect,
    globalDirectory: () => input.sources().global,
    registerMcp: (scope: "global" | "project", name: string, server: Mcp.ServerConfig) =>
      register(scope, { type: "mcp", name, server}),
    registerPlugin: (target: string) => register("global", { type: "plugin", target }),
    checkRule,
    preview: (change: Settings.Change) => prepare(change).pipe(Effect.map((source) => source.preview)),
    apply,
  }
}

function patchText(text: string, key: string, value: Schema.Json | null) {
  const names = parts(key)
  const options = { formattingOptions: { insertSpaces: true, tabSize: 2, eol: text.includes("\r\n") ? "\r\n" : "\n" } }
  if ((Settings.referenceName(key) !== undefined || key === "warming" || key === "catalog.mcp_notes") && isRecord(value)) {
    const root = parseTree(text, [], { allowTrailingComma: true })
    const node = root && findNodeAtLocation(root, names)
    if (node?.type === "object") {
      // Edit only changed members so comments and formatting on the other members survive.
      const before: Record<string, Schema.Json> = getNodeValue(node)
      return [...new Set([...Object.keys(before), ...Object.keys(value)])].reduce(
        (source, member) =>
          Equal.equals(before[member], value[member])
            ? source
            : applyEdits(source, modify(source, [...names, member], value[member], options)),
        text,
      )
    }
  }
  // Remove empty parents too: an empty tool_output object masks lower layers; worktree requires directory.
  if (value === null) {
    const root = parseTree(text, [], { allowTrailingComma: true })
    while (root && names.length > 1 && findNodeAtLocation(root, names.slice(0, -1))?.children?.length === 1) names.pop()
  }
  return applyEdits(text, modify(text, names, value ?? undefined, options))
}
