export * as FoldDecision from "./fold-decision.js"

import type { ContextUsage } from "@opencode/schema/context-usage"
import { Provider } from "@opencode/schema/provider"
import { DateTime } from "effect"
import { SessionCompaction } from "./compaction.js"
import type { SessionContext } from "./context.js"
import type { FoldPlan } from "./fold-plan.js"
import type { SessionMessage } from "./message.js"
import { toLLMMessages } from "./runner/to-llm-message.js"
import { SessionUsage } from "./usage.js"

type Messages = readonly SessionMessage.Info[]
export type Target = {
  model: Pick<SessionContext.Loaded["model"], "ref" | "cache" | "cost" | "limit">
  agent?: SessionMessage.Assistant["agent"]
}

function matches(message: SessionMessage.Assistant, target: Target) {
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
  const at = messages.findLastIndex((m) => m.type === "assistant")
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
  const until = created + (Provider.cacheLifetimeMs(target?.model.cache?.ttl) ?? 300_000)
  const ping =
    warming &&
    warming.providerID === anchor.model.providerID &&
    warming.modelID === anchor.model.id &&
    warming.attempts > 0 &&
    warming.status !== "miss"
  return { at, tokens, cached, until: ping ? Math.max(until, warming.cacheUntil) : until }
}

// The inspector has no live provider or tool registry. Count full tool results, but not the assistant
// output already included in the last measurement, just as the runner does in estimatePrompt.
function previewTokens(messages: Messages, target: Target, cache: ReturnType<typeof window>) {
  const anchor = cache && messages[cache.at]
  const measured = cache
    ? SessionCompaction.promptTokens(cache.tokens) + cache.tokens.output + cache.tokens.reasoning
    : 0
  const tail = toLLMMessages(messages.slice(cache?.at ?? 0), target.model.ref)
  return tail.reduce((sum, message) => {
    if (message.role === "assistant" && message.id === anchor?.id) return sum
    return message.content.reduce((size, part) => size + SessionCompaction.estimatePart(part), sum)
  }, measured)
}

/** One prefix is rewritten once, even if several (possibly interleaved) groups get smaller. */
export function decide(input: {
  messages: Messages
  ranges: readonly FoldPlan.Range[]
  policy: FoldPlan.Policy
  buffer?: SessionCompaction.Settings["buffer"]
  now: number
  warming: ContextUsage.Warming | null
  preparing: boolean
  target?: Target
  context?: SessionContext.Loaded
}): ContextUsage.Decision | undefined {
  const { messages, policy, target } = input
  const pending = input.ranges.filter(({ fold }) => fold.status !== "applied" && !fold.hold)
  const first = pending[0]?.fold
  if (!first) return
  const savedTokens = pending.reduce((sum, { fold }) => sum + fold.originalTokens - fold.replacementTokens, 0)
  const reuseRequests = policy.reuse_requests ?? 3
  const base = { savedTokens, reuseRequests }
  if (policy.apply_when === "immediate") return { ...base, apply: true, reason: "immediate" }

  const cache = window(messages, target, input.warming)
  const warm = cache && cache.until > input.now ? cache : undefined
  const lastGoal = messages.findLast((m) => m.type === "user")
  const last = messages.findLast((m) => m.type !== "idle")
  const continuing = last?.type === "assistant" && last.content.some((p) => p.type === "tool")
  // Give the current goal a chance to collect related steps as they leave the protected tail.
  const collecting =
    continuing &&
    first.goalID !== undefined &&
    first.goalID === lastGoal?.id &&
    first.sourceIDs.length < (policy.range_messages ?? 3) &&
    first.status === "candidate"
  if (!warm && !collecting) return { ...base, apply: true, reason: "cold" }

  if (target) {
    const ceiling = SessionCompaction.calculateCeiling(target.model.limit, input.buffer)
    // The runner has the full shaped request. An inspector must not load tools or start the provider.
    const size = input.context
      ? SessionCompaction.estimateContext(input.context)
      : previewTokens(messages, target, cache)
    if (size >= ceiling) return { ...base, apply: true, reason: "pressure" }
  }
  if (!warm) return { ...base, apply: false, reason: "collecting" }
  const held = { ...base, apply: false, cacheUntil: warm.until }
  if (policy.apply_when === "cold") return { ...held, reason: "expiry" }
  if (input.preparing || (policy.precompute && continuing && !pending.some(({ fold }) => fold.status === "prepared")))
    return { ...held, reason: "draft" }
  if (collecting) return { ...held, reason: "collecting" }

  // The first affected step's measured input precedes its tool call. Without that measurement,
  // conservatively charge for the whole remaining cached prefix rather than assume a free rewrite.
  const start = messages.find((m) => m.id === first.sourceIDs[0])
  const untouched =
    target && start?.type === "assistant" && start.tokens && matches(start, target)
      ? SessionCompaction.promptTokens(start.tokens)
      : 0
  const rewriteTokens = Math.max(0, warm.cached - untouched - savedTokens)
  const price = target && SessionUsage.rate(target.model.cost, SessionCompaction.promptTokens(warm.tokens))
  if (!price || !(price.cache.write || price.input)) return { ...held, rewriteTokens, reason: "unknown" }
  const write = price.cache.write || price.input
  const rewriteUSD = (rewriteTokens * Math.max(0, write - price.cache.read)) / 1_000_000
  const savingsUSD = (savedTokens * price.cache.read * reuseRequests) / 1_000_000
  const generation = pending.reduce((total, {fold}) => total + (fold.generationUSD ?? 0), 0)
  const apply = savingsUSD > rewriteUSD + generation
  return { ...held, rewriteTokens, rewriteUSD, savingsUSD, apply, reason: apply ? "saving" : "cost" }
}
