import path from "node:path"
import { Config } from "@opencode/core/config"
import { ConfigSettings } from "@opencode/core/config/settings"
import { SettingsCatalog } from "@opencode/core/config/settings-catalog"
import { App } from "@opencode/core/app"
import { ConfigFlag } from "@opencode/schema/config/flag"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Permission } from "@opencode/core/permission"
import { AbsolutePath } from "@opencode/schema/schema"
import { Settings } from "@opencode/schema/settings"
import { ConflictError, InvalidRequestError, ServiceUnavailableError } from "@opencode/protocol/errors"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import type { HttpServerRequest } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { explicitDirectory, locationErrors } from "../location"
import { ServerInfo } from "../server-info"

const unavailable = () =>
  new ServiceUnavailableError({ service: "settings", message: "Configuration editor unavailable" })
const editor = Effect.gen(function* () {
  if (!(yield* Flag.enabled("web_settings"))) return yield* unavailable()
  const config = yield* Config.Service
  if (!config.settings) return yield* unavailable()
  return config.settings
})

function failure(error: unknown) {
  if (!(error instanceof ConfigSettings.Rejected)) return unavailable()
  if (error.reason === "conflict") return new ConflictError({ message: "Configuration changed since it was read" })
  return new InvalidRequestError({
    kind: error.reason,
    message: "This setting cannot be changed to the requested value",
  })
}

const withFlags = (inspection: Settings.Inspection) =>
  Flag.all.pipe(Effect.map((flags) => new Settings.Inspection({ ...inspection, flags })))

export const SettingsHandler = HttpApiBuilder.group(Api, "server.settings", (handlers) =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const locations = yield* LocationServiceMap.Service

    // The server defaults belong to its configuration directory, independently of the process working directory.
    function atSource(
      ctx: {
        request: HttpServerRequest.HttpServerRequest
        query: { readonly location?: { readonly directory?: string } }
      },
      scope?: Settings.Scope,
    ) {
      const directory = explicitDirectory(ctx.request, ctx.query.location)
      return <A, E, R>(operation: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          if (directory !== undefined && !path.isAbsolute(directory))
            return yield* new InvalidRequestError({
              field: "location",
              message: "Expected an absolute project directory",
            })
          if (scope && (scope === "global" ? directory : !directory))
            return yield* new InvalidRequestError({
              field: "scope",
              message: "Project settings require a project directory; server defaults omit it",
            })
          const ref = Location.Ref.make({ directory: AbsolutePath.make(directory ?? global.config) })
          return yield* operation.pipe(Effect.provide(locations.get(ref)), locationErrors)
        })
    }

    // Labs must remain reachable when the configuration editor itself is switched off.
    const labs = Effect.gen(function* () {
      const config = yield* Config.Service
      if (!config.settings) return yield* unavailable()
      const app = yield* App.Service
      const inspection = yield* config.settings.inspect("global").pipe(Effect.mapError(unavailable))
      const target = inspection.target
      if (!target) return yield* unavailable()
      const winner = inspection.sources.findLast((source) => source.keys.includes("experimental"))
      const shadowed = winner && winner.path !== target.path && winner.kind !== "global"
      const flags = yield* Flag.all
      const switches = Object.entries(ConfigFlag.registry).map(([key, description]) => {
        const name = key as ConfigFlag.Key
        const supported = !ConfigFlag.localOnly.has(name) || app.channel === "local" || app.channel === "dev"
        return { key, description, enabled: flags[name].enabled,
          writable: supported && !shadowed && target.status === "ready" && flags[name].source !== "env" }
      })
      return { settings: config.settings, source: target.id, view: new Settings.Labs({ revision: target.revision, switches }) }
    })

    return handlers
      .handle("experimental.settings.labs", (ctx) => labs.pipe(Effect.map((result) => result.view), atSource(ctx, "global")))
      .handle("experimental.settings.setLab", (ctx) =>
        Effect.gen(function* () {
          const { settings, source, view } = yield* labs
          if (!view.switches.some((item) => item.key === ctx.payload.key && item.writable))
            return yield* new InvalidRequestError({ field: "key", message: "Feature is unknown or controlled elsewhere" })
          const saved = yield* settings.apply(new Settings.Change({
            scope: "global", source, revision: ctx.payload.revision, key: `experimental.${ctx.payload.key}`, value: ctx.payload.enabled,
          }), true).pipe(Effect.mapError(failure))
          if (!saved.reloaded) return yield* unavailable()
          return (yield* labs).view
        }).pipe(atSource(ctx, "global")),
      )
      .handle("experimental.settings.catalog", (ctx) =>
        Effect.gen(function* () {
          yield* editor
          const fields = SettingsCatalog.list()
          const host = yield* ServerInfo.Service
          if (explicitDirectory(ctx.request, ctx.query.location) || !host.hostSettings) return fields
          return [...fields, ...(yield* Effect.tryPromise(host.hostSettings).pipe(Effect.mapError(unavailable)))]
        }).pipe(atSource(ctx)),
      )
      .handle("experimental.settings.inspect", (ctx) =>
        editor.pipe(
          Effect.flatMap((editor) => editor.inspect(ctx.query.scope).pipe(Effect.mapError(unavailable))),
          Effect.flatMap(withFlags),
          atSource(ctx, ctx.query.scope),
        ),
      )
      .handle("experimental.settings.checkRule", (ctx) =>
        Effect.gen(function* () {
          const settings = yield* editor
          const options = yield* Permission.evaluateOptions
          return settings.checkRule(ctx.payload, options)
        }).pipe(atSource(ctx)),
      )
      .handle("experimental.settings.preview", (ctx) =>
        editor.pipe(
          Effect.flatMap((editor) => editor.preview(ctx.payload).pipe(Effect.mapError(failure))),
          atSource(ctx, ctx.payload.scope),
        ),
      )
      .handle("experimental.settings.apply", (ctx) =>
        Effect.gen(function* () {
          const settings = yield* editor
          const saved = yield* settings.apply(ctx.payload).pipe(Effect.mapError(failure))
          return new Settings.Saved({ ...saved, inspection: yield* withFlags(saved.inspection) })
        }).pipe(atSource(ctx, ctx.payload.scope)),
      )
  }),
)
