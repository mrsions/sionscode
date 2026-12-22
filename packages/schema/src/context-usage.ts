export * as ContextUsage from "./context-usage.js"

import { Schema } from "effect"
import { optional } from "./schema.js"
import { SessionMessage } from "./session-message.js"
import { ConfigWarming } from "./config/warming.js"
import { Provider } from "./provider.js"

export const CachePolicy = Schema.Struct({
  ttl: Schema.optionalKey(Provider.CacheTTL),
  rule: Schema.Literals(["Warm", "Off", "InvalidInterval", "CacheOutlivesWindow"]),
  intervalMs: Schema.optionalKey(Schema.Number),
  durationMs: Schema.optionalKey(Schema.Number),
  maxAttempts: Schema.optionalKey(Schema.Int),
  activity: Schema.optionalKey(ConfigWarming.Activity),
}).annotate({ identifier: "ContextUsage.CachePolicy" })
export type CachePolicy = typeof CachePolicy.Type

export const Decision = Schema.Struct({
  apply: Schema.Boolean,
  reason: Schema.Literals([
    "immediate",
    "pressure",
    "cold",
    "expiry",
    "idle",
    "collecting",
    "draft",
    "unknown",
    "cost",
    "saving",
  ]),
  savedTokens: Schema.Int,
  reuseRequests: Schema.Int,
  cacheUntil: Schema.optionalKey(Schema.Finite),
  rewriteTokens: Schema.optionalKey(Schema.Int),
  rewriteUSD: Schema.optionalKey(Schema.Finite),
  savingsUSD: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "ContextUsage.Decision" })
export type Decision = typeof Decision.Type

export const Fold = Schema.Struct({
  nodeID: Schema.String.pipe(optional),
  level: Schema.Int.pipe(optional),
  children: Schema.Array(Schema.String).pipe(optional),
  hold: Schema.Literals(["minimum", "draft"]).pipe(optional),
  generationUSD: Schema.Finite.pipe(optional),
  goalID: Schema.optionalKey(SessionMessage.ID),
  goal: Schema.optionalKey(Schema.String),
  sourceIDs: Schema.Array(SessionMessage.ID),
  status: Schema.Literals(["candidate", "prepared", "applied", "archived"]),
  replacement: Schema.String,
  originalTokens: Schema.Int,
  replacementTokens: Schema.Int,
  appliedAt: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "ContextUsage.Fold" })
export type Fold = typeof Fold.Type

export const Warming = Schema.Struct({
  providerID: Schema.String,
  modelID: Schema.String,
  status: Schema.Literals(["scheduled", "waiting", "sending", "limit", "expired", "miss"]),
  attempts: Schema.Int,
  maxAttempts: Schema.NullOr(Schema.Int),
  intervalMs: Schema.Number,
  ttlMs: Schema.Number,
  ttlKnown: Schema.Boolean,
  activity: ConfigWarming.Activity,
  until: Schema.Number,
  cacheUntil: Schema.Number,
  nextAt: Schema.NullOr(Schema.Number),
}).annotate({ identifier: "ContextUsage.Warming" })
export type Warming = typeof Warming.Type

export const Info = Schema.Struct({
  enabled: Schema.Boolean,
  handoff: Schema.optionalKey(Schema.Struct({
    checkpoint: SessionMessage.ID,
    previous: Schema.optionalKey(SessionMessage.ID),
    roots: Schema.Int,
    requests: Schema.Int,
    corrections: Schema.Int,
    open: Schema.Int,
    unresolved: Schema.Array(SessionMessage.ID),
  })),
  hierarchyInactive: Schema.Boolean.pipe(optional),
  preparing: Schema.optionalKey(Schema.Boolean),
  decision: Schema.optionalKey(Decision),
  messageCount: Schema.Int,
  lastMessageID: Schema.optionalKey(SessionMessage.ID),
  protectedFrom: Schema.optionalKey(SessionMessage.ID),
  folds: Schema.Array(Fold),
}).annotate({ identifier: "ContextUsage.Info" })
export type Info = typeof Info.Type
