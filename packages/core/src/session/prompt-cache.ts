export * as PromptCache from "./prompt-cache.js"

import type { ContextUsage } from "@opencode/schema/context-usage"
import { Provider } from "@opencode/schema/provider"
import { DateTime } from "effect"
import type { SessionContext } from "./context.js"
import type { SessionMessage } from "./message.js"

export const defaultTTL = 5 * 60_000

type Messages = readonly SessionMessage.Info[]
export type Target = {
  model: Pick<SessionContext.Loaded["model"], "ref" | "cache">
  agent?: SessionMessage.Assistant["agent"]
}

export function matches(message: SessionMessage.Assistant, target: Target) {
  const ref = target.model.ref
  return (
    message.model.id === ref.id &&
    message.model.providerID === ref.providerID &&
    message.model.variant === ref.variant &&
    (target.agent === undefined || message.agent === target.agent)
  )
}

/** A view extends the warming budget, not the measured cache lifetime. Only matching pings can extend it. */
export function window(messages: Messages, target: Target | undefined, warming: ContextUsage.Warming | null) {
  const at = messages.findLastIndex(
    (m) => m.type === "assistant" || (m.type === "compaction" && m.status === "completed"),
  )
  const anchor = messages[at]
  if (
    anchor?.type !== "assistant" ||
    anchor.error ||
    !anchor.time.completed ||
    !anchor.tokens ||
    (target && !matches(anchor, target))
  )
    return

  const tokens = anchor.tokens
  const cached = tokens.cache.read + tokens.cache.write
  if (cached <= 0) return
  const created = DateTime.toEpochMillis(anchor.time.created)
  const until = created + (Provider.cacheLifetimeMs(target?.model.cache?.ttl) ?? defaultTTL)
  if (
    warming &&
    warming.providerID === anchor.model.providerID &&
    warming.modelID === anchor.model.id &&
    warming.attempts > 0
  ) {
    if (warming.status === "miss") return
    return { at, tokens, cached, until: Math.max(until, warming.cacheUntil) }
  }
  return { at, tokens, cached, until }
}
