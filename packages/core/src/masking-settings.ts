export * as MaskingSettings from "./masking-settings.js"

import { ModelMasking } from "@opencode/schema/model-masking"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Schema, Semaphore } from "effect"
import { Global } from "@opencode/util/global"
import { AbsolutePath } from "@opencode/schema/schema"
import { Location } from "@opencode/schema/location"
import { Flag } from "./flag.js"
import { LocationServiceMap } from "./location-service-map.js"
import { KV } from "./kv.js"
import type { Codec } from "./model-masking/codec.js"

const key = "model-masking/private/rules"
const Saved = Schema.Struct({
  revision: Schema.Int,
  rules: Schema.Array(Schema.Struct({ ...ModelMasking.Rule.fields, pattern: Schema.String })),
})
type Saved = typeof Saved.Type

export class Invalid extends Schema.TaggedError<Invalid>()("InvalidMaskingRule", { code: Schema.String }) {}

export interface Interface {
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
  const previous = new Map(saved.rules.map((rule) => [rule.id, rule.pattern]))
  const ids = new Set<string>()
  const rules = input.rules.map((rule) => {
    if (!rule.id || rule.id.length > 80 || ids.has(rule.id) || !rule.name.trim() || rule.name.length > 100)
      throw new Invalid({ code: "rule" })
    ids.add(rule.id)
    const pattern = rule.pattern ?? previous.get(rule.id)
    if (!pattern) throw new Invalid({ code: "pattern" })
    return { ...rule, pattern }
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
      const enabled = Flag.enabled("model_masking").pipe(
        Effect.provide(locations.get(base)),
        Effect.mapError(() => new Invalid({ code: "rule" })),
      )
      const lock = yield* Semaphore.make(1)
      const read = Effect.gen(function* () {
        const saved = yield* kv.get(key)
        if (saved === undefined) return { revision: 0, rules: [] }
        if (!Schema.is(Saved)(saved)) return yield* new Invalid({ code: "rule" })
        return saved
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
            const masked = codec.mask(input.sample)
            codec.verify()
            return { masked }
          })
        }),
        open: Effect.gen(function* () {
          const saved = yield* read
          if (!saved.rules.some((rule) => rule.enabled) || !(yield* enabled)) return
          const codec = yield* load
          return yield* checked(() => codec.compileRules(saved.rules)())
        }),
      })
    }),
  )

export const node = makeGlobalNode({ service: Service, layer, deps: [KV.node, Global.node, LocationServiceMap.node] })
