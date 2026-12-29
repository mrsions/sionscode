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

    const update = Effect.fnUntraced(function* (version?: string) {
      const host = yield* ServerInfo.Service
      if (!host.serviceUpdate) return null
      const ref = Location.Ref.make({ directory: AbsolutePath.make(global.config) })
      const enabled = yield* Flag.enabled("service_update_prompt").pipe(
        Effect.provide(locations.get(ref)),
        locationErrors,
      )
      return enabled ? host.serviceUpdate(version) : null
    })

    const boot = Effect.gen(function* () {
      const host = yield* ServerInfo.Service
      if (!host.serviceBoot) return
      const ref = Location.Ref.make({ directory: AbsolutePath.make(global.config) })
      const enabled = yield* Flag.enabled("web_settings").pipe(Effect.provide(locations.get(ref)), locationErrors)
      if (enabled) return host.serviceBoot
    })
    const bootError = () => new ServiceUnavailableError({ service: "settings", message: "Startup registration unavailable" })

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
    const labs = Effect.fnUntraced(function* (contextual: boolean) {
      const config = yield* Config.Service
      if (!config.settings) return yield* unavailable()
      const app = yield* App.Service
      const defaults = yield* config.settings.inspect("global").pipe(Effect.mapError(unavailable))
      // Flags read a whole experimental block. Edit its owning scope rather than creating a
      // project block that would silently mask the other inherited flags.
      const winner = defaults.sources.findLast((source) => source.keys.includes("experimental"))
      const scope = contextual && winner?.kind === "project" ? "project" : "global"
      const inspection = scope === "global" ? defaults : yield* config.settings.inspect(scope).pipe(Effect.mapError(unavailable))
      const target = inspection.target
      if (!target) return yield* unavailable()
      const shadowed = winner && winner.path !== target.path && (scope !== "global" || winner.kind !== "global")
      const flags = yield* Flag.all
      const switches = Object.entries(ConfigFlag.registry).map(([key, description]) => {
        const name = key as ConfigFlag.Key
        const supported = !ConfigFlag.localOnly.has(name) || app.channel === "local" || app.channel === "dev"
        return { key, description, enabled: flags[name].enabled,
          writable: supported && !shadowed && target.status === "ready" && flags[name].source !== "env" }
      })
      const revision = contextual ? `${target.id}:${target.revision}` : target.revision
      return { settings: config.settings, source: target.id, revision: target.revision, scope,
        view: new Settings.Labs({ revision, scope, switches }) } as const
    })

    return handlers
      .handle("experimental.settings.boot", () =>
        Effect.gen(function* () {
          const configure = yield* boot
          if (!configure) return null
          return yield* Effect.tryPromise(() => configure()).pipe(Effect.mapError(bootError))
        }),
      )
      .handle("experimental.settings.setBoot", ({ payload }) =>
        Effect.gen(function* () {
          const configure = yield* boot
          if (!configure) return yield* bootError()
          return yield* Effect.tryPromise(() => configure(payload.enabled)).pipe(Effect.mapError(bootError))
        }),
      )
      .handle("experimental.settings.update", () => update())
      .handle("experimental.settings.requestUpdate", ({ payload }) => update(payload.version))
      .handle("experimental.settings.labs", (ctx) =>
        labs(!!explicitDirectory(ctx.request, ctx.query.location)).pipe(Effect.map((result) => result.view), atSource(ctx)),
      )
      .handle("experimental.settings.setLab", (ctx) =>
        Effect.gen(function* () {
          const read = labs(!!explicitDirectory(ctx.request, ctx.query.location))
          const { settings, source, scope, revision, view } = yield* read
          if (!view.switches.some((item) => item.key === ctx.payload.key && item.writable))
            return yield* new InvalidRequestError({ field: "key", message: "Feature is unknown or controlled elsewhere" })
          if (ctx.payload.revision !== view.revision)
            return yield* new ConflictError({ message: "Configuration changed since it was read" })
          const saved = yield* settings.apply(new Settings.Change({
            scope, source, revision, key: `experimental.${ctx.payload.key}`, value: ctx.payload.enabled,
          }), true).pipe(Effect.mapError(failure))
          if (!saved.reloaded) return yield* unavailable()
          return (yield* read).view
        }).pipe(atSource(ctx)),
      )
      .handle("experimental.settings.catalog", (ctx) =>
        Effect.gen(function* () {
          yield* editor
          const fields = SettingsCatalog.list(yield* Flag.enabled("compaction_jobs"))
          const host = yield* ServerInfo.Service
          if (explicitDirectory(ctx.request, ctx.query.location)) return fields
          const catalog = [...fields]
          if (host.serviceBoot)
            catalog.push(new Settings.Field({
              key: "service.startOnBoot",
              access: "existing",
              paths: [],
              description: "Start the service before sign-in at system startup. Windows requires administrator approval.",
            }))
          if (host.hostSettings)
            catalog.push(...(yield* Effect.tryPromise(host.hostSettings).pipe(Effect.mapError(unavailable))))
          return catalog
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
