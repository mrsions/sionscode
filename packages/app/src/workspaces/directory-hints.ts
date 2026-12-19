import { getDirectory, getFilename } from "@opencode/util/path"

// Use the shortest common depth that distinguishes every path with the same display name.
// Omit the final directory when the row already shows it as its title.
export function directoryHints<T>(items: readonly T[], nameOf: (item: T) => string, directoryOf: (item: T) => string) {
  const hints = new Map<string, string>()

  for (const [name, group] of Map.groupBy(items, nameOf)) {
    if (group.length < 2) continue
    const directories = group.map(directoryOf)
    const omitName = directories.every((path) => getFilename(path) === name)

    const paths = directories.map((directory) => {
      const path = omitName ? getDirectory(directory) : directory

      return path.replaceAll("\\", "/").replace(/\/+$/, "").split("/")
    })

    for (let depth = 1; ; depth++) {
      const labels = paths.map((parts) => parts.slice(-depth).join("/") || "/")

      if (new Set(labels).size < group.length && paths.some((parts) => parts.length > depth)) continue
      directories.forEach((directory, index) => hints.set(directory, labels[index]))
      break
    }
  }

  return hints
}
