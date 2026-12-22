import fuzzysort from "fuzzysort"
import type { IconProps } from "@opencode/ui/icon"
import type { SettingsView } from "./surface"
import type { LocalProject } from "@/shell/state/layout"

export type SettingsSearchResult = {
  id: string
  title: string
  keywords: string
  description: string
  owner: string
  page: string
  server?: string
  project?: string
  projectName?: string
  projectHint?: string
  projectInfo?: LocalProject
  entity?: boolean
  topLevel?: boolean
  /** The page icon a top-level result shows. */
  icon?: IconProps["name"]
  view: SettingsView
}

// A project setting needs an explicit qualifier. A folder alone should find the
// project, not every setting in it. Only search the path shown beside the name.
function settingQuery(value: string, item: SettingsSearchResult) {
  if (!item.projectName) return value
  const name = normalize(item.projectName)
  const padded = ` ${value} `

  if (padded.includes(` ${name} `)) return normalize(padded.replace(` ${name} `, " "))

  if (!item.projectHint) return ""
  const path = normalize(item.projectHint)

  const rest = value
    .split(" ")
    .filter((term) => !path.includes(term))
    .join(" ")

  return rest === value ? "" : rest
}

export function rankSettings(query: string, items: SettingsSearchResult[]) {
  const value = normalize(query)

  if (!value) return []
  const pathQuery = value.replaceAll("\\", "/")

  return items
    .flatMap((item) => {
      const query = settingQuery(item.projectHint ? pathQuery : value, item)

      if (!query) return []
      const tokens = query.split(" ")
      const title = normalize(item.title)
      const primary = normalize(`${title} ${item.keywords}`)
      const description = normalize(item.description)
      const context = normalize(`${item.owner} ${item.entity ? "" : item.page} ${item.projectHint ?? ""}`)
      const fuzzy = fuzzysort.single(query, title)?.score ?? 0

      // Context qualifies a setting match; a project name alone should not return all its controls.
      if (!tokens.some((token) => `${primary} ${description}`.includes(token)) && fuzzy < 0.6) return []

      const score =
        title === query
          ? 5
          : tokens.every((token) => title.includes(token))
            ? 4
            : tokens.every((token) => primary.includes(token))
              ? 3
              : tokens.every((token) => `${primary} ${description} ${context}`.includes(token))
                ? 2
                : fuzzy >= 0.6
                  ? 1
                  : 0

      if (!score) return []

      return [{ item, score }]
    })
    .sort(
      (a, b) =>
        Number(!!b.item.topLevel) - Number(!!a.item.topLevel) ||
        b.score - a.score ||
        a.item.title.localeCompare(b.item.title),
    )
    .map((result) => result.item)
}

function normalize(value: string) {
  return value.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ")
}
