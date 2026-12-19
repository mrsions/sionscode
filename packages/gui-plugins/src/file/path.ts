import { encodeFilePath, getFilename, isMachinePath, parseMachinePath } from "@opencode/util/path"
import type { Files } from "@opencode/plugin/gui"

export function pathToFileUrl(filepath: string): string {
  return `file://${encodeFilePath(filepath)}`
}

/** A file tab id is "//" and the encoded path, so its stored key stays the `file://<path>` it was before plugins. */
export const fileTabId = (file: Files, path: string) => `//${encodeFilePath(file.resolve(path))}`

export const fileTabPath = (file: Files, id: string) => file.resolve(`file:${id}`)

export const isFileTab = (id: string) => id.startsWith("//")

export function fileTabFolders(file: Files, ids: readonly string[]) {
  return distinguishingFolders(ids.flatMap((id) => (isFileTab(id) ? [fileTabPath(file, id)] : [])))
}

/** Drop shared trailing folders, then keep just enough parents to tell namesakes apart. */
export function distinguishingFolders(paths: readonly string[]) {
  const folders = new Map<string, string>()
  const groups = new Map<string, string[]>()

  for (const path of paths) {
    const name = getFilename(path)
    const group = groups.get(name)

    if (group) group.push(path)
    else groups.set(name, [path])
  }

  for (const group of groups.values()) {
    if (group.length < 2) continue

    const parts = group.map((path) => path.split(/[/\\]/).slice(0, -1))

    while (parts.every((path) => path.length && path.at(-1) === parts[0].at(-1))) {
      for (const path of parts) path.pop()
    }

    for (let depth = 1; ; depth++) {
      const labels = parts.map((path) => path.slice(-depth).join("/") || ".")

      if (new Set(labels).size < group.length && parts.some((path) => path.length > depth)) continue
      group.forEach((path, index) => folders.set(path, labels[index]))
      break
    }
  }

  return folders
}

export function resolveOpenInAppPath(root: string, path: string): string {
  if (!path) return root

  if (path.startsWith("skill://") || isMachinePath(path)) return path

  const source = parseMachinePath(root)

  if (source) return `${source.machine}:${resolveOpenInAppPath(source.path, path)}`

  const windowsRoot = root.startsWith("\\\\") || /^[A-Za-z]:[\\/]/.test(root)

  if (path.startsWith("/") || (windowsRoot && path.startsWith("\\")) || /^[A-Za-z]:[\\/]/.test(path)) return path

  if (!root) return path

  const separator = root.includes("\\") ? "\\" : "/"
  const relative = windowsRoot ? path.replace(/^[\\/]+/, "") : path

  return `${root.replace(/[\\/]+$/, "")}${separator}${windowsRoot ? relative.replaceAll(separator === "\\" ? "/" : "\\", separator) : relative}`
}

export function openInAppParentPath(path: string) {
  const value = path.replace(/[\\/]+$/, "")
  const index = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"))

  if (index < 0) return path

  if (index === 0) return value.slice(0, 1)

  if (index === 2 && /^[A-Za-z]:/.test(value)) return value.slice(0, 3)

  return value.slice(0, index)
}
