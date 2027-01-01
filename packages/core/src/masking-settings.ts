export * as MaskingSettings from "./masking-settings.js"

import { ModelMasking } from "@opencode/schema/model-masking"
import { Nsfw } from "@opencode/util/nsfw"
import { korean, english } from "@opencode/util/nsfw-words"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Schema, Semaphore } from "effect"
import { Global } from "@opencode/util/global"
import { AbsolutePath } from "@opencode/schema/schema"
import { Location } from "@opencode/schema/location"
import { Flag } from "./flag.js"
import { LocationServiceMap } from "./location-service-map.js"
import { KV } from "./kv.js"
import type { Codec } from "./model-masking/codec.js"

const filterKey = "model-masking/nsfw"
const defaults: ModelMasking.Filter = {
  revision: 0,
  requests: true,
  replies: true,
  wholeBlock: false,
  numbered: false,
  secretAliases: true,
  mosaicImages: false,
  mosaicVideos: false,
  mosaicAll: false,
  replacement: "***",
  dictionary: korean + "\n" + english,
}

const key = "model-masking/private/rules"
const Saved = Schema.Struct({
  revision: Schema.Int,
  rules: Schema.Array(Schema.Struct({ ...ModelMasking.Rule.fields, pattern: Schema.String })),
})
type Saved = typeof Saved.Type

export class Invalid extends Schema.TaggedError<Invalid>()("InvalidMaskingRule", { code: Schema.String }) {}

export interface Interface {
  readonly display: Effect.Effect<Nsfw.Filter["apply"] | undefined>
  readonly filterEnabled: Effect.Effect<boolean, Invalid>
  readonly filter: Effect.Effect<ModelMasking.Filter, Invalid>
  readonly updateFilter: (input: ModelMasking.Filter) => Effect.Effect<ModelMasking.Filter, Invalid>
  readonly enabled: Effect.Effect<boolean, Invalid>
  readonly get: Effect.Effect<ModelMasking.Settings, Invalid>
  readonly update: (input: ModelMasking.Update) => Effect.Effect<ModelMasking.Settings, Invalid>
  readonly preview: (input: ModelMasking.Preview) => Effect.Effect<{ masked: string }, Invalid>
  readonly open: Effect.Effect<Codec | undefined, Invalid>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/MaskingSettings") {}

function visible(saved: Saved): ModelMasking.Settings {
  return { revision: saved.revision, rules: saved.rules.map(({ pattern: _, ...rule }) => rule) }
}

function merge(saved: Saved, input: ModelMasking.Update) {
  if (input.revision !== saved.revision) throw new Invalid({ code: "conflict" })
  const previous = new Map(saved.rules.map((rule) => [rule.id, rule]))
  const ids = new Set<string>()
  const rules = input.rules.map((rule) => {
    if (!rule.id || rule.id.length > 80 || ids.has(rule.id) || !rule.name.trim() || rule.name.length > 100)
      throw new Invalid({ code: "rule" })
    ids.add(rule.id)
    const prior = previous.get(rule.id)
    const pattern = rule.pattern ?? prior?.pattern
    if (!pattern) throw new Invalid({ code: "pattern" })
    const numbered = rule.numbered ?? prior?.numbered
    return { ...rule, pattern, ...(numbered !== undefined && { numbered }) }
  })
  return { rules, revision: saved.revision + 1 }
}

// Never attach parser exceptions (RE2 diagnostics can include the private pattern).
const load = Effect.promise(() => import("./model-masking/codec.js"))
const checked = <A>(run: () => A) =>
  Effect.gen(function* () {
    const codec = yield* load
    return yield* Effect.try({
      try: run,
      catch: (error) =>
        error instanceof Invalid
          ? error
          : new Invalid({ code: error instanceof codec.Invalid ? error.code : "pattern" }),
    })
  })

export const layer: Layer.Layer<Service, never, KV.Service | Global.Service | LocationServiceMap.Service> =
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const kv = yield* KV.Service
      const global = yield* Global.Service
      const locations = yield* LocationServiceMap.Service
      // Rules belong to the server. Read Labs at the same source as the settings UI:
      // a cached project (or its own experimental block) must never bypass protection.
      const base = Location.Ref.make({ directory: AbsolutePath.make(global.config) })
      const flags = Flag.all.pipe(
        Effect.provide(locations.get(base)),
        Effect.mapError(() => new Invalid({ code: "rule" })),
      )
      const enabled = Effect.map(flags, (state) => state.model_masking.enabled)
      const filterEnabled = Effect.map(flags, (state) => state.nsfw_filter.enabled)
      const lock = yield* Semaphore.make(1)
      const read = Effect.gen(function* () {
        const saved = yield* kv.get(key)
        if (saved === undefined) return { revision: 0, rules: [] }
        if (!Schema.is(Saved)(saved)) return yield* new Invalid({ code: "rule" })
        return saved
      })
      const filter = Effect.gen(function* () {
        const value: unknown = yield* kv.get(filterKey)
        if (value === undefined) return defaults
        if (!Schema.is(ModelMasking.Filter)(value)) return yield* new Invalid({ code: "dictionary" })
        // Older dictionaries with a custom marker keep using it on the wire.
        return { ...defaults, ...value, secretAliases: value.secretAliases ?? value.replacement === defaults.replacement }
      })
      // Share just the immutable trie. All stream cursors and alias maps are per invocation.
      let cached: { revision: number; filter: Nsfw.Filter } | undefined
      const activeFilter = Effect.gen(function* () {
        const settings = yield* filter
        if (cached?.revision === settings.revision) return cached.filter
        const result = Nsfw.compile(settings)
        if ("error" in result) return yield* new Invalid({ code: result.error })
        cached = { revision: settings.revision, filter: result.filter }
        return result.filter
      })
      const prepare = Effect.fnUntraced(function* (input: ModelMasking.Update) {
        const current = yield* read
        const codec = yield* load
        return yield* checked(() => {
          const saved = merge(current, input)
          return { saved, create: codec.compileRules(saved.rules) }
        })
      })
      return Service.of({
        enabled,
        filterEnabled,
        filter,
        // Live tool progress can arrive many times per second. Reuse the compiled
        // dictionary, including changes made through updateFilter, between requests.
        display: Effect.gen(function* () {
          if (!(yield* filterEnabled)) return
          const current = cached?.filter ?? (yield* activeFilter)
          return current.replies ? current.apply : undefined
        }).pipe(Effect.orElseSucceed(() => undefined)),
        updateFilter: (input) =>
          lock.withPermits(1)(
            Effect.gen(function* () {
              const current = yield* filter
              if (input.revision !== current.revision) return yield* new Invalid({ code: "conflict" })
              // Preserve options omitted by older clients.
              const saved = {
                ...input,
                revision: current.revision + 1,
                numbered: input.numbered ?? current.numbered ?? false,
                secretAliases: input.secretAliases ?? current.secretAliases ?? true,
                mosaicImages: input.mosaicImages ?? current.mosaicImages ?? false,
                mosaicVideos: input.mosaicVideos ?? current.mosaicVideos ?? false,
                mosaicAll: input.mosaicAll ?? current.mosaicAll ?? false,
              }
              const result = Nsfw.compile(saved)
              if ("error" in result) return yield* new Invalid({ code: result.error })
              yield* kv.set(filterKey, saved)
              cached = { revision: saved.revision, filter: result.filter }
              return saved
            }),
          ),
        get: Effect.map(read, visible),
        update: (input) =>
          lock.withPermits(1)(
            Effect.gen(function* () {
              const { saved } = yield* prepare(input)
              yield* kv.set(key, saved)
              return visible(saved)
            }),
          ),
        preview: Effect.fnUntraced(function* (input) {
          if (input.sample.length > 16_384) return yield* new Invalid({ code: "limit" })
          const { create } = yield* prepare(input)
          return yield* checked(() => {
            const codec = create()
            const masked = codec.prepare((mask) => mask(input.sample))
            codec.verify()
            return { masked }
          })
        }),
        open: Effect.gen(function* () {
          const state = yield* flags
          const nsfw = state.nsfw_filter.enabled ? yield* activeFilter : undefined
          const rules = state.model_masking.enabled ? (yield* read).rules : []
          if (!nsfw && !rules.some((rule) => rule.enabled)) return
          const codec = yield* load
          return yield* checked(() => codec.compileRules(rules, nsfw)())
        }),
      })
    }),
  )

export const node = makeGlobalNode({ service: Service, layer, deps: [KV.node, Global.node, LocationServiceMap.node] })
