export * as AccountUsage from "./account-usage.js"

import { ModelFallback } from "@opencode/schema/model-fallback"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Clock, Context, Effect, Layer, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { App } from "./app.js"
import { Credential } from "./credential.js"
import { CopilotModels } from "./github-copilot/models.js"
import { Integration } from "./integration.js"
import { KV } from "./kv.js"
import { SharedCache } from "./shared-cache.js"
import { UsageLimits } from "./usage-limits.js"

const CodexWindow = Schema.Struct({
  used_percent: Schema.Finite,
  limit_window_seconds: Schema.Finite,
  reset_at: Schema.optional(Schema.NullOr(Schema.Finite)),
})
const CodexUsage = Schema.Struct({
  rate_limit: Schema.Struct({
    primary_window: Schema.NullOr(CodexWindow),
    secondary_window: Schema.optional(Schema.NullOr(CodexWindow)),
  }),
})
export function codexWindows(body: unknown): ModelFallback.Window[] {
  const rate = Schema.decodeUnknownSync(CodexUsage)(body).rate_limit
  const windows: ModelFallback.Window[] = []
  for (const meter of [rate.primary_window, rate.secondary_window]) {
    if (!meter) continue
    const seconds = meter.limit_window_seconds
    const name = seconds === 18000 ? "5h" : seconds === 604800 ? "week" : undefined
    if (!name) continue
    windows.push({
      name,
      remaining: Math.max(0, Math.min(100, 100 - meter.used_percent)),
      unit: "percent",
      limited: meter.used_percent >= 100,
      ...(meter.reset_at == null ? {} : { resetsAt: meter.reset_at * 1000 }),
    })
  }
  return windows
}

const CopilotWindow = Schema.Struct({
  unlimited: Schema.Boolean,
  percent_remaining: Schema.Finite,
  quota_remaining: Schema.optional(Schema.Finite),
  quota_reset_at: Schema.optional(Schema.Finite),
  entitlement: Schema.optional(Schema.Union([Schema.String, Schema.Finite])),
  overage_permitted: Schema.optional(Schema.Boolean),
})
const CopilotUsage = Schema.Struct({
  token_based_billing: Schema.optional(Schema.Boolean),
  quota_reset_date_utc: Schema.optional(Schema.String),
  quota_snapshots: Schema.optional(
    Schema.Struct({
      chat: Schema.optional(CopilotWindow),
      premium_interactions: Schema.optional(CopilotWindow),
    }),
  ),
  monthly_quotas: Schema.optional(Schema.Struct({ chat: Schema.Finite })),
  limited_user_quotas: Schema.optional(Schema.Struct({ chat: Schema.Finite })),
})

export function copilotWindows(body: unknown): ModelFallback.Window[] {
  const usage = Schema.decodeUnknownSync(CopilotUsage)(body)
  // Date-only responses have no exact reset time to show.
  const globalReset = usage.quota_reset_date_utc?.includes("T") ? Date.parse(usage.quota_reset_date_utc) : NaN
  const windows: ModelFallback.Window[] = []
  for (const [category, meter] of [
    ["chat", usage.quota_snapshots?.chat],
    ["premium", usage.quota_snapshots?.premium_interactions],
  ] as const) {
    if (!meter || meter.unlimited || Number(meter.entitlement) === 0) continue
    const remaining = meter.quota_remaining
    const count = remaining !== undefined && remaining >= 0
    const reset = meter.quota_reset_at ? meter.quota_reset_at * (meter.quota_reset_at < 1e12 ? 1000 : 1) : globalReset
    windows.push({
      category,
      name: "month",
      remaining: count ? remaining : Math.max(0, Math.min(100, meter.percent_remaining)),
      unit: count ? (usage.token_based_billing ? "credits" : "requests") : "percent",
      ...(count && { percentRemaining: meter.percent_remaining }),
      // A spent premium meter does not preclude included models. Paid overages may also allow more requests.
      limited:
        category === "chat" &&
        meter.overage_permitted === false &&
        (count ? remaining === 0 : meter.percent_remaining === 0),
      ...(Number.isFinite(reset) ? { resetsAt: reset } : {}),
    })
  }
  if (!usage.quota_snapshots?.chat && usage.monthly_quotas?.chat && usage.limited_user_quotas) {
    const remaining = Math.max(0, usage.limited_user_quotas.chat)
    windows.push({
      category: "chat",
      name: "month",
      remaining,
      unit: "requests",
      percentRemaining: (100 * remaining) / usage.monthly_quotas.chat,
      limited: remaining === 0,
      ...(Number.isFinite(globalReset) ? { resetsAt: globalReset } : {}),
    })
  }
  return windows
}

/** A confirmed exhausted meter can preclude a request until its actual reset, even across restarts. */
export function depleted(usage: ModelFallback.Allowance | undefined, now: number, provider: string) {
  if (usage?.status !== "available" || usage.updatedAt === undefined) return false
  return usage.windows.some(
    (w) =>
      w.limited &&
      w.resetsAt !== undefined &&
      w.resetsAt > now &&
      (w.providerID === undefined || w.providerID === provider),
  )
}

export interface Interface {
  readonly get: (id: Credential.ID) => Effect.Effect<ModelFallback.Allowance>
  readonly cached: (id: Credential.ID) => Effect.Effect<ModelFallback.Allowance | undefined>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/AccountUsage") {}
const unsupported: ModelFallback.Allowance = { status: "unsupported", windows: [] }
const cacheKey = (id: Credential.ID) => `model-fallback/usage/${id}`

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const app = yield* App.Service
    const cache = yield* SharedCache.Service
    const send = yield* FetchHttpClient.Fetch
    const credentials = yield* Credential.Service
    const integrations = yield* Integration.Service
    const consoleUsage = yield* UsageLimits.Service
    const cached = (id: Credential.ID) =>
      kv.get(cacheKey(id)).pipe(Effect.map((value) => (Schema.is(ModelFallback.Allowance)(value) ? value : undefined)))
    const read = Effect.fn("AccountUsage.read")(function* (saved: Credential.Info) {
      const copilot = saved.integrationID === "github-copilot" && saved.value.type === "oauth"
      const codex =
        saved.integrationID === "openai" &&
        saved.value.type === "oauth" &&
        ["chatgpt-browser", "chatgpt-headless"].includes(saved.value.methodID)
      if (saved.integrationID !== "opencode" && !copilot && !codex) return unsupported
      const connection = { type: "credential" as const, id: saved.id, label: saved.label, method: saved.value.type }
      const credential = yield* integrations.connection.resolve(connection)
      if (!credential || credential.type === "external") return unsupported
      const windows: ModelFallback.Window[] = []
      if (saved.integrationID === "opencode") {
        const info = yield* consoleUsage.forCredential(credential)
        if (!info) return unsupported
        if (info.go) {
          for (const [key, name] of [
            ["rolling", "5h"],
            ["weekly", "week"],
            ["monthly", "month"],
          ] as const) {
            const meter = info.go[key]
            windows.push({
              name,
              remaining: Math.max(0, Math.min(100, 100 - meter.percent)),
              unit: "percent",
              limited: meter.limited,
              resetsAt: meter.resetsAt,
              providerID: "opencode-go",
            })
          }
        }
        for (const budget of info.budgets.filter((b) => b.coverage === "all" && b.per === "set")) {
          windows.push({
            name: "month",
            remaining: Math.max(0, budget.limit - budget.spent),
            unit: "USD",
            ...(budget.limit > 0 && {
              percentRemaining: (100 * Math.max(0, budget.limit - budget.spent)) / budget.limit,
            }),
            limited: budget.spent >= budget.limit,
            resetsAt: budget.resetsAt,
            providerID: "opencode",
            ...(budget.shared ? { shared: `${info.workspace.usageURL}/${budget.id}` } : {}),
          })
        }
      } else if (credential.type === "oauth") {
        windows.push(
          ...(yield* Effect.tryPromise(async (signal) => {
            const account = credential.metadata?.accountID
            const enterprise = credential.metadata?.enterpriseUrl
            const url = copilot
              ? CopilotModels.userURL(typeof enterprise === "string" ? enterprise : undefined)
              : "https://chatgpt.com/backend-api/wham/usage"
            const response = await send(url, {
              headers: copilot
                ? {
                    authorization: `Bearer ${credential.refresh}`,
                    accept: "application/json",
                    "User-Agent": App.useragent(app),
                    "X-GitHub-Api-Version": CopilotModels.userApiVersion,
                  }
                : {
                    authorization: `Bearer ${credential.access}`,
                    ...(typeof account === "string" ? { "ChatGPT-Account-Id": account } : {}),
                  },
              redirect: "error",
              signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
            })
            if (!response.ok) throw new Error(`Usage: HTTP ${response.status}`)
            const body = await response.json()
            return copilot ? copilotWindows(body) : codexWindows(body)
          })),
        )
      }
      if (!windows.length) return unsupported
      return { status: "available" as const, updatedAt: yield* Clock.currentTimeMillis, windows }
    })
    return Service.of({
      cached,
      get: Effect.fn("AccountUsage.get")(function* (id) {
        const saved = yield* credentials.get(id)
        if (!saved) return unsupported
        return yield* cache.get({
          key: `account-usage:${id}:${SharedCache.fingerprint(JSON.stringify(saved.value))}`,
          interval: "1 minute",
          load: read(saved).pipe(
            Effect.catch(() =>
              cached(id).pipe(
                Effect.map((last) => ({
                  ...(last?.updatedAt === undefined ? {} : { updatedAt: last.updatedAt }),
                  status: "failed" as const,
                  windows: last?.windows ?? [],
                })),
              ),
            ),
            Effect.tap((result) => kv.set(cacheKey(id), result)),
          ),
        })
      }),
    })
  }),
)
export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [App.node, KV.node, SharedCache.node, Credential.node, Integration.node, UsageLimits.node],
})
