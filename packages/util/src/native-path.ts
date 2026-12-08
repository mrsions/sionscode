import { parseMachinePath } from "./path.js"

/** A server or machine directory and the directory where this computer mounts it. */
export type NativePathMapping = { readonly source: string; readonly target: string }

/** Keeps machine identity separate from the path: equal paths on different computers never alias. */
export function nativeSource(value: string) {
  const prefixed = parseMachinePath(value)
  const absolute = prefixed?.path ?? value
  const parsed = nativePath(absolute)
  if (!parsed) return
  return { machine: prefixed?.machine ?? "local", absolute, ...parsed }
}

/** Resolve server/machine mappings without falling back to another machine's mounts. */
export function resolveNativeSource(value: string, mappings: readonly NativePathMapping[], localMachine?: string) {
  const source = nativeSource(value)
  if (!source) return
  return resolveNativePath(
    source.absolute,
    mappings.flatMap((mapping) => {
      const parsed = nativeSource(mapping.source)
      return parsed?.machine === source.machine ? [{ source: parsed.absolute, target: mapping.target }] : []
    }),
    source.machine === localMachine,
  )
}

/** Absolute filesystem paths only: never URLs, shell expressions, device paths or traversal. */
export function nativePath(value: string) {
  if (!value || /[\x00-\x1f\x7f]/.test(value)) return
  const windows = /^[a-z]:[\\/]/i.test(value) || /^[\\/]{2}/.test(value)
  const normalized = windows ? value.replaceAll("\\", "/") : value
  const share = /^\/\/([^/]+)\/([^/]+)(?:\/|$)/.exec(normalized)
  const root = windows
    ? (/^[a-z]:\//i.exec(normalized)?.[0] ?? (share ? `//${share[1]}/${share[2]}/` : undefined))
    : normalized.startsWith("/")
      ? "/"
      : undefined
  if (!root) return
  const segments = normalized.slice(root.length).split("/").filter(Boolean)
  if (segments.some((part) => part === "." || part === "..")) return
  if (
    windows &&
    [...(share ? share.slice(1) : []), ...segments].some(
      (part) => /[<>:"|?*]|[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
    )
  )
    return
  const path = root + segments.join("/")
  return { path, windows, segments, root }
}

/** Most-specific directory wins; a remote path without a matching mapping stays unavailable. */
export function resolveNativePath(value: string, mappings: readonly NativePathMapping[], local: boolean) {
  const input = nativePath(value)
  if (!input) return
  const match = mappings
    .flatMap((mapping) => {
      const source = nativePath(mapping.source)
      const target = nativePath(mapping.target)
      if (!source || !target || source.windows !== input.windows) return []
      const key = (path: string) => (source.windows ? path.toLowerCase() : path)
      const prefix = source.path.replace(/\/$/, "")
      if (key(input.path) !== key(source.path) && !key(input.path).startsWith(`${key(prefix)}/`)) return []
      return [{ source, target }]
    })
    .sort((a, b) => b.source.path.length - a.source.path.length)[0]
  // Preserve direct local paths, including the separator spelling accepted by existing desktop integrations.
  if (!match) return local ? value : undefined
  const suffix = input.segments.slice(match.source.segments.length)
  // A POSIX backslash is a filename character, not a Windows directory separator.
  if (match.target.windows && suffix.some((part) => part.includes("\\"))) return
  const result = nativePath(`${match.target.path.replace(/\/$/, "")}/${suffix.join("/")}`)
  return result?.windows ? result.path.replaceAll("/", "\\") : result?.path
}
