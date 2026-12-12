export * as ActionTrail from "./action-trail.js"

export const instruction =
  "Keep a chronological action trail. Group related steps by what someone tried, where, why, and what actually happened. Distinguish failed attempts from fixes and planned work. Use natural landmarks such as PlayerMove.Move rather than paths alone."

// Bound the extra prompt cost without losing the beginning of a long investigation.
export type Policy = {
  instruction?: string
  sampling?: "uniform" | "recent" | "earliest"
  kinds?: readonly ("user" | "assistant" | "tool" | "shell")[]
  keywords?: readonly string[]
  max_cues?: number
  cue_chars?: number
  protect_messages?: number
  range_messages?: number
  min_saved_tokens?: number
}

export function excerpt(text: string, size: number) {
  if (size === 0) return ""
  const value = text.trim().replace(/\s+/gu, " ")
  if (value.length <= size) return value
  return `${value.slice(0, size).replace(/[\uD800-\uDBFF]$/u, "")}…`
}

export function landmarks<T>(items: readonly T[], policy: Policy = {}) {
  const count = policy.max_cues ?? 32
  if (!count) return []
  if (items.length <= count) return items
  if (policy.sampling === "earliest") return items.slice(0, count)
  if (policy.sampling === "recent" || count === 1) return items.slice(-count)
  return Array.from({ length: count }, (_, i) => items[Math.round((i * (items.length - 1)) / (count - 1))]!)
}

export function matches(text: string, policy: Policy) {
  if (!policy.keywords?.length) return true
  const lower = text.toLowerCase()
  return policy.keywords.some((keyword) => lower.includes(keyword.toLowerCase()))
}
