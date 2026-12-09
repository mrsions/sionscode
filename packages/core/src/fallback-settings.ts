export * as FallbackSettings from "./fallback-settings.js"

import { ModelFallback } from "@opencode/schema/model-fallback"
import { FallbackRanking } from "@opencode/util/fallback-ranking"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Clock, Context, Effect, FiberHandle, Layer, Schema, Semaphore } from "effect"
import { FetchHttpClient } from "effect/http"
import { KV } from "./kv.js"

const day = 86_400_000
const prefix = "model-fallback/"
const accountPrefix = `${prefix}accounts/`
const snapshotKey = `${prefix}benchmarks`
const keyName = `${prefix}private/aa-key`
const optionalNumber = Schema.optional(Schema.NullOr(Schema.Finite))
const Page = Schema.Struct({
  pagination: Schema.Struct({ has_more: Schema.Boolean }),
  data: Schema.Array(
    Schema.Struct({
      slug: Schema.String,
      evaluations: Schema.NullOr(Schema.Struct({ artificial_analysis_intelligence_index: optionalNumber })),
      pricing: Schema.NullOr(
        Schema.Struct({ price_1m_input_tokens: optionalNumber, price_1m_output_tokens: optionalNumber }),
      ),
    }),
  ),
})
const Cache = Schema.Struct({
  benchmarks: Schema.Record(Schema.String, ModelFallback.Benchmark),
  updatedAt: Schema.Finite,
})
const decodePage = Schema.decodeUnknownSync(Page)

async function download(key: string, signal: AbortSignal, send: typeof fetch) {
  const result: Record<string, ModelFallback.Benchmark> = {}
  for (let page = 1; page <= 100; page++) {
    const response = await send(`https://artificialanalysis.ai/api/v2/language/models/free?page=${page}`, {
      headers: { "x-api-key": key },
      redirect: "error",
      signal,
    })
    if (!response.ok) throw new Error(`Artificial Analysis: HTTP ${response.status}`)
    const body = decodePage(await response.json())
    for (const row of body.data) {
      const score = row.evaluations?.artificial_analysis_intelligence_index
      const input = row.pricing?.price_1m_input_tokens
      const output = row.pricing?.price_1m_output_tokens
      result[row.slug] = {
        ...(score == null ? {} : { score }),
        ...(input == null || output == null ? {} : { price: (3 * input + output) / 4 }),
      }
    }
    if (!body.pagination.has_more) return result
  }
  throw new Error("Artificial Analysis: too many pages")
}

export class InvalidTarget extends Schema.TaggedError<InvalidTarget>()("FallbackInvalidTarget", {
  message: Schema.String,
}) {}

export interface Interface {
  readonly get: (refreshIfDue?: boolean) => Effect.Effect<ModelFallback.Settings>
  readonly update: (input: ModelFallback.Update) => Effect.Effect<ModelFallback.Settings, InvalidTarget>
  readonly refresh: () => Effect.Effect<ModelFallback.Settings>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/FallbackSettings") {}
export const EnvironmentKey = Context.Reference<string | undefined>("@opencode/FallbackSettings/EnvironmentKey", {
  defaultValue: () => process.env.AA_API_KEY,
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const send = yield* FetchHttpClient.Fetch
    const environmentKey = (yield* EnvironmentKey)?.trim()
    const lock = yield* Semaphore.make(1)
    const background = yield* FiberHandle.make<void>()
    let nextCheck = 0
    let error: string | undefined
    const key = Effect.gen(function* () {
      const saved = yield* kv.get(keyName)
      if (typeof saved === "string" && saved) return { source: "settings" as const, value: saved }
      return { source: environmentKey ? ("environment" as const) : ("none" as const), value: environmentKey }
    })
    const layout = kv
      .get(`${prefix}layout`)
      .pipe(Effect.map((value) => (Schema.is(ModelFallback.Layout)(value) ? value : FallbackRanking.emptyLayout)))
    const read = Effect.gen(function* () {
      const [order, accounts, cache, auth, targets] = yield* Effect.all([
        kv.get(`${prefix}order`),
        KV.scanAll(kv, accountPrefix),
        kv.get(snapshotKey),
        key,
        layout,
      ])
      const snapshot = Schema.is(Cache)(cache) ? cache : undefined
      return ModelFallback.Settings.make({
        order: Schema.is(ModelFallback.Order)(order) ? order : { preset: "performance", models: [] },
        layout: targets,
        accounts: Object.fromEntries(
          accounts.map(({ key, value }) => [
            key.slice(accountPrefix.length),
            Schema.is(Schema.Array(Schema.String))(value) ? value : [],
          ]),
        ),
        benchmarks: snapshot?.benchmarks ?? {},
        updatedAt: snapshot?.updatedAt,
        keySource: auth.source,
        error,
      })
    })
    const refresh = lock.withPermit(
      Effect.gen(function* () {
        const auth = yield* key
        const now = yield* Clock.currentTimeMillis
        nextCheck = now + day
        if (!auth.value) {
          error = "AA_API_KEY is not configured"
          return
        }
        const apiKey = auth.value
        const data = yield* Effect.tryPromise({
          try: (signal) => download(apiKey, AbortSignal.any([signal, AbortSignal.timeout(30_000)]), send),
          catch: (cause) =>
            cause instanceof Error && /^Artificial Analysis: HTTP \d+$/.test(cause.message)
              ? cause.message
              : "Artificial Analysis data could not be refreshed",
        }).pipe(Effect.result)
        if (data._tag === "Failure") {
          error = data.failure
          nextCheck = now + 900_000
          return
        }
        yield* kv.set(snapshotKey, { benchmarks: data.success, updatedAt: now })
        error = undefined
      }),
    )
    return Service.of({
      get: Effect.fn("FallbackSettings.get")(function* (refreshIfDue = false) {
        const settings = yield* read
        const now = yield* Clock.currentTimeMillis
        if (
          refreshIfDue &&
          settings.keySource !== "none" &&
          now >= nextCheck &&
          now - (settings.updatedAt ?? 0) >= day
        ) {
          nextCheck = now + day
          yield* FiberHandle.run(background, refresh, { onlyIfMissing: true })
        }
        return settings
      }),
      refresh: () => refresh.pipe(Effect.andThen(read)),
      update: (input) =>
        lock.withPermit(
          Effect.gen(function* () {
            if (input.edit) {
              const result = FallbackRanking.edit(yield* layout, input.edit)
              if ("error" in result) return yield* new InvalidTarget({ message: result.error })
              yield* kv.set(`${prefix}layout`, { ...result.layout })
            }
            if (input.order)
              yield* kv.set(`${prefix}order`, { preset: input.order.preset, models: [...new Set(input.order.models)] })
            if (input.accounts)
              yield* kv.set(`${accountPrefix}${input.accounts.integrationID}`, [...new Set(input.accounts.ids)])
            if (input.apiKey !== undefined) {
              const saved = input.apiKey.trim()
              yield* saved ? kv.set(keyName, saved) : kv.remove(keyName)
              nextCheck = 0
              error = undefined
            }
            return yield* read
          }),
        ),
    })
  }),
)
export const node = makeGlobalNode({ service: Service, layer, deps: [KV.node] })
