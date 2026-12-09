export * as SessionFallback from "./fallback.js"

import { ModelFallback } from "@opencode/schema/model-fallback"
import { FallbackRanking } from "@opencode/util/fallback-ranking"
import { Event } from "@opencode/schema/event"
import { SessionError } from "@opencode/schema/session-error"
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Clock, Context, Effect, Layer, Schema } from "effect"
import { AccountUsage } from "../account-usage.js"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { EventTable } from "../event/sql.js"
import { FallbackSettings } from "../fallback-settings.js"
import { Integration } from "../integration.js"
import { IntegrationConnection } from "../integration/connection.js"
import { KV } from "../kv.js"
import { Model } from "../model.js"
import { ModelResolver } from "../model-resolver.js"
import { Provider } from "../provider.js"
import { SessionCompaction } from "./compaction.js"
import { SessionContext } from "./context.js"
import { StepFailedError } from "./error.js"
import { SessionEvent } from "./event.js"
import { SessionRunnerModel } from "./runner/model.js"
import { SessionMessageTable } from "./sql.js"

export type Reason = "quota" | "credit" | "length" | "model-budget" | "unavailable"

export function reason(error: SessionError.Error, overflow: boolean): Reason | undefined {
  if (overflow) return "length"
  // A model can be present in the provider catalog but absent from this particular subscription.
  if (
    (error.status === 403 || error.status === 404) &&
    /"code"\s*:\s*"(?:model_not_found|model_not_available|model_access_denied)"/.test(error.response?.body ?? "")
  )
    return "unavailable"
  switch (error.type) {
    case "provider.model-budget-limit":
      return "model-budget"
    case "provider.quota":
      return error.status === 402 ||
        /insufficient_quota|insufficient.credits?|credit.balance|billing_hard_limit_reached/i.test(
          error.response?.body ?? error.message,
        )
        ? "credit"
        : "quota"
    case "provider.free-limit":
    case "provider.go-limit":
    case "provider.chatgpt-limit":
      return "quota"
    default:
      return undefined
  }
}

const id = (model: Pick<Model.Ref, "providerID" | "id">) => `${model.providerID}/${model.id}`
const cooldownPrefix = "model-fallback/cooldown/"
function cooldownKey(route: ModelFallback.Route, integration: Integration.ID, accountWide: boolean) {
  return cooldownPrefix + JSON.stringify([integration, route.account ?? null, accountWide ? null : id(route.model)])
}

/** An explicit provider reset survives the next prompt and a server restart. Never invent a reset time. */
export function resetsAt(error: SessionError.Error, now: number) {
  if (error.retryAfterMs && error.retryAfterMs > 0) return now + error.retryAfterMs
  const seconds = /"resets?_at"\s*:\s*(\d{10})(?:\.\d+)?\s*[,}]/.exec(error.response?.body ?? "")?.[1]
  const time = Number(seconds) * 1000
  return time > now ? time : undefined
}

type Progress = typeof SessionEvent.FallbackAdvanced.data.Type
const plannedType = Event.versionedType(SessionEvent.FallbackPlanned.type, SessionEvent.FallbackPlanned.durable.version)
const advancedType = Event.versionedType(
  SessionEvent.FallbackAdvanced.type,
  SessionEvent.FallbackAdvanced.durable.version,
)

export interface Turn {
  readonly requestedModel?: Model.Ref
  readonly route: () => ModelFallback.Route
  readonly advance: (why: Reason, error: SessionError.Error, minInput?: number) => Effect.Effect<boolean>
}

/** Snapshot the order once per delivered message. The event cursor survives tool steps, handoff and restart. */
const make = Effect.gen(function* () {
  const bus = yield* Bus.Service
  const catalog = yield* Model.Service
  const providers = yield* Provider.Service
  const models = yield* SessionRunnerModel.Service
  const integrations = yield* Integration.Service
  const usage = yield* AccountUsage.Service
  const settings = yield* FallbackSettings.Service
  const db = (yield* Database.Service).db
  const kv = yield* KV.Service

  return Effect.fn("SessionFallback.open")(function* (selected: SessionContext.Selection) {
    const sessionID = selected.session.id
    const [user] = yield* db
      .select({ id: SessionMessageTable.id, data: SessionMessageTable.data })
      .from(SessionMessageTable)
      .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "user")))
      .orderBy(desc(SessionMessageTable.seq))
      .limit(1)
      .all()
      .pipe(Effect.orDie)
    if (!user) return
    const turnID = user.id
    const rows = yield* db
      .select({ type: EventTable.type, data: EventTable.data })
      .from(EventTable)
      .where(
        and(
          eq(EventTable.aggregate_id, sessionID),
          inArray(EventTable.type, [plannedType, advancedType]),
          sql`json_extract(${EventTable.data}, '$.turnID') = ${turnID}`,
        ),
      )
      .orderBy(asc(EventTable.seq))
      .all()
      .pipe(Effect.orDie)
    const history = rows
      .filter((row) => row.type === advancedType)
      .map((row) => Schema.decodeUnknownSync(SessionEvent.FallbackAdvanced.data)(row.data))
    const existing = rows.find((row) => row.type === plannedType)
    const [available, snapshot, accounts] = yield* Effect.all([
      catalog.available(),
      providers.snapshot(),
      integrations.list(),
    ])
    const byID = new Map(available.map((m) => [id(m), m]))
    const labels = new Map(
      accounts.flatMap((group) =>
        group.connections.map(
          (c) => [IntegrationConnection.key(c), c.type === "credential" ? c.label : c.name] as const,
        ),
      ),
    )
    const connections = new Map(accounts.map((group) => [group.id, group.connections]))
    const integrationID = (ref: Model.Ref) =>
      snapshot.records.get(ref.providerID)?.provider.integrationID ?? Integration.ID.make(ref.providerID)
    const required = new Set(
      ("files" in user.data ? (user.data.files ?? []) : [])
        .map((file) => {
          const type = file.mime.split("/")[0]
          return file.mime === "application/pdf" ? "pdf" : type
        })
        .filter((type) => ["image", "audio", "video", "pdf"].includes(type)),
    )
    const compatible = (model: Model.Info) =>
      Model.supportsText(model) &&
      (!selected.tools.definitions.length || model.capabilities.tools) &&
      [...required].every((type) => model.capabilities.input.some((modality) => modality === type))
    const now = yield* Clock.currentTimeMillis
    const cooldowns = new Map(
      (yield* KV.scanAll(kv, cooldownPrefix)).flatMap(({ key, value }) =>
        typeof value === "number" && value > now ? [[key, value] as const] : [],
      ),
    )
    const allowances = new Map<string, ModelFallback.Allowance>()
    for (const group of accounts) {
      for (const account of group.connections) {
        if (account.type !== "credential") continue
        const remaining = yield* usage.cached(account.id)
        if (remaining) allowances.set(IntegrationConnection.key(account)!, remaining)
      }
    }
    function cooling(route: ModelFallback.Route, time: number) {
      const group = integrationID(route.model)
      return (
        (cooldowns.get(cooldownKey(route, group, false)) ?? 0) > time ||
        (cooldowns.get(cooldownKey(route, group, true)) ?? 0) > time ||
        (route.account && AccountUsage.depleted(allowances.get(route.account), time, route.model.providerID))
      )
    }
    const build = Effect.fnUntraced(function* () {
      const primary = yield* models.select(selected.session, () => Effect.succeed(available))
      const first = Model.Ref.make({
        providerID: primary.info.providerID,
        id: primary.info.id,
        variant: primary.variant,
      })
      const config = yield* settings.get(true)
      const visible = "metadata" in user.data ? user.data.metadata?.fallbackModels : undefined
      const active = Array.isArray(visible)
        ? new Set(visible.filter((v): v is string => typeof v === "string"))
        : undefined
      const ids = available.filter((model) => compatible(model) && (!active || active.has(id(model)))).map(id)
      const ranked = FallbackRanking.targets(ids, config.order, FallbackRanking.measurements(ids, config.benchmarks), config.layout)
      const routes: ModelFallback.Route[] = []
      for (const key of FallbackRanking.itinerary(id(first), ranked)) {
        const info = byID.get(key)
        if (!info) continue
        const model = key === id(first) ? first : Model.Ref.make({ id: info.id, providerID: info.providerID })
        const group = integrationID(model)
        const list = connections.get(group) ?? []
        if (list.length === 0) {
          routes.push({ model })
          continue
        }
        const source = snapshot.records.get(model.providerID)?.sourceConnection
        const ring: ModelFallback.Route[] = []
        for (const connection of FallbackRanking.ordered(
          list,
          config.accounts[group] ?? [],
          (c) => IntegrationConnection.key(c)!,
        )) {
          if (
            connection.status ||
            (connection !== list[0] && !ModelResolver.canRouteAccount(model.providerID, connection, source))
          )
            continue
          ring.push({ model, account: IntegrationConnection.key(connection) })
        }
        // If the first usable account is in the middle, wrap once before moving to the next model.
        const start = ring.findIndex((route) => !cooling(route, now))
        if (start > 0) routes.push(...ring.slice(start), ...ring.slice(0, start))
        else routes.push(...ring)
      }
      const plan = { sessionID, turnID, requestedModel: first, routes }
      yield* bus.publish(SessionEvent.FallbackPlanned, plan)
      return plan
    })
    const plan = existing ? Schema.decodeUnknownSync(SessionEvent.FallbackPlanned.data)(existing.data) : yield* build()
    const routes = plan.routes
    const excludedAccounts = new Set(history.flatMap((h) => (h.excludedAccount ? [h.excludedAccount] : [])))
    const excludedModels = new Set(history.flatMap((h) => (h.excludedModel ? [h.excludedModel] : [])))
    let minimum = Math.max(0, ...history.map((h) => h.minInput ?? 0))
    let index = history.at(-1)?.index ?? 0
    const routeName = (route: ModelFallback.Route) =>
      `${id(route.model)}${route.account ? ` · ${labels.get(route.account) ?? route.account}` : ""}`
    const eligible = (route: ModelFallback.Route, time: number) => {
      const model = byID.get(id(route.model))
      if (
        !model ||
        excludedModels.has(id(route.model)) ||
        (minimum && SessionCompaction.inputWindow(model.limit) < minimum)
      )
        return false
      if (cooling(route, time)) return false
      if (route.account === undefined) return true
      const group = connections.get(integrationID(route.model))
      const account = group?.find((c) => IntegrationConnection.key(c) === route.account)
      return (
        !!account &&
        !account.status &&
        !excludedAccounts.has(route.account) &&
        (account === group?.[0] ||
          ModelResolver.canRouteAccount(
            route.model.providerID,
            account,
            snapshot.records.get(route.model.providerID)?.sourceConnection,
          ))
      )
    }
    const advance = Effect.fnUntraced(function* (why: Reason, error: SessionError.Error, minInput?: number) {
      const previous = routes[index]
      if (!previous) return false
      const time = yield* Clock.currentTimeMillis
      const reset = (why === "quota" || why === "credit") && resetsAt(error, time)
      if (reset) {
        const key = cooldownKey(previous, integrationID(previous.model), why === "credit")
        cooldowns.set(key, reset)
        yield* kv.set(key, reset)
      }
      const excludedAccount = why === "credit" ? previous.account : undefined
      const excludedModel = why === "length" || why === "model-budget" ? id(previous.model) : undefined
      if (excludedAccount) excludedAccounts.add(excludedAccount)
      if (excludedModel) excludedModels.add(excludedModel)
      minimum = Math.max(minimum, minInput ?? 0)
      let next = index + 1
      while (next < routes.length && !eligible(routes[next], time)) next++
      const destination = routes[next]
      const progress: Progress = {
        sessionID,
        turnID,
        index: next,
        reason: error.type,
        excludedAccount,
        excludedModel,
        minInput: minimum,
        description: `${routeName(previous)}: ${error.message} → ${destination ? routeName(destination) : "No fallback candidates remain"}`,
      }
      yield* bus.publish(SessionEvent.FallbackAdvanced, progress)
      index = next
      return !!destination
    })
    if (index < routes.length && !eligible(routes[index], now))
      yield* advance("unavailable", {
        type: "fallback.unavailable",
        message: "Account or model is unavailable or its allowance is exhausted",
      })
    if (index >= routes.length)
      return yield* new StepFailedError({
        error: {
          type: "fallback.exhausted",
          message: "No eligible fallback model and account remain for this message",
        },
      })
    return {
      requestedModel: plan.requestedModel ?? routes[0]?.model,
      route: () => routes[index],
      advance,
    } satisfies Turn
  })
})

export class Service extends Context.Service<Service, Effect.Success<typeof make>>()("@opencode/SessionFallback") {}
export const node = makeLocationNode({
  service: Service,
  layer: Layer.effect(Service, make),
  deps: [
    Bus.node,
    Model.node,
    Provider.node,
    SessionRunnerModel.node,
    Integration.node,
    AccountUsage.node,
    FallbackSettings.node,
    Database.node,
    KV.node,
  ],
})
