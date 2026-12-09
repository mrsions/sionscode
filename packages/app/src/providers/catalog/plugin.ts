import type { ConfigEntry, PluginInfo } from "@opencode/client/promise"
import { comparablePathKey, encodeFilePath } from "@opencode/util/path"
import { Predicate } from "effect"

export function pluginLabel(plugin: PluginInfo) {
  if (plugin.id) return plugin.id

  if (plugin.source.type === "package") return plugin.source.target

  if (plugin.source.type === "local") return plugin.source.path

  return plugin.source.type
}

// Compare the server's absolute plugin path with declarations relative to each declaring file, even for a remote OS.
function pluginTarget(target: string, file?: string) {
  if (target.startsWith("file://")) {
    try {
      const url = new URL(target)
      const path = decodeURIComponent(url.pathname)

      return comparablePathKey(url.host ? `//${url.host}${path}` : path.replace(/^\/([a-z]:\/)/i, "$1"))
    } catch {
      return undefined
    }
  }

  if (file && (target.startsWith("./") || target.startsWith("../"))) {
    const base = new URL(`file://${encodeFilePath(file)}`)

    return pluginTarget(new URL(encodeFilePath(target), base).href)
  }

  return comparablePathKey(target)
}

export function pluginFiles(entries: readonly ConfigEntry[]) {
  const files = new Map<string, string | undefined>()

  for (const entry of entries) {
    if (entry.type !== "document") continue

    for (const value of entry.info.plugins ?? []) {
      const shorthand = Predicate.isString(value)

      // A disable selector matches plugin IDs. It does not declare a package or a local path.
      if (shorthand && value.startsWith("-")) continue
      const target = shorthand ? value : value.package
      const key = pluginTarget(target, entry.path)

      if (key) files.set(key, entry.path)
    }
  }

  return (plugin: PluginInfo) => {
    const source = plugin.source

    if (source.type === "local") return files.get(comparablePathKey(source.path))

    if (source.type === "package") return files.get(source.target)
  }
}
