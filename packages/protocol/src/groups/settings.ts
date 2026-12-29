import { Settings } from "@opencode/schema/settings"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { ConflictError, InvalidRequestError, LocationNotFoundError, ServiceUnavailableError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

const BootStatus = Schema.Struct({ enabled: Schema.Boolean, disabled: Schema.Boolean })
const experimental = "Experimental: may change without compatibility guarantees."
const readErrors = [InvalidRequestError, LocationNotFoundError, ServiceUnavailableError] as const
const errors = [...readErrors, ConflictError] as const
const annotations = (method: string, summary: string) =>
  OpenApi.annotations({
    identifier: `experimental.settings.${method}`,
    summary,
    description: experimental,
  })

export const SettingsGroup = HttpApiGroup.make("server.settings")
  .add(
    HttpApiEndpoint.get("experimental.settings.boot", "/api/experimental/settings/boot", {
      success: Schema.NullOr(BootStatus),
      error: readErrors,
    }).annotateMerge(annotations("boot", "Read the service's system startup registration")),
  )
  .add(
    HttpApiEndpoint.patch("experimental.settings.setBoot", "/api/experimental/settings/boot", {
      payload: Schema.Struct({ enabled: Schema.Boolean }),
      success: BootStatus,
      error: readErrors,
    }).annotateMerge(annotations("setBoot", "Change the service's system startup registration")),
  )
  .add(
    HttpApiEndpoint.get("experimental.settings.update", "/api/experimental/settings/update", {
      success: Schema.NullOr(Settings.ServiceUpdate),
      error: readErrors,
    }).annotateMerge(annotations("update", "Read the service's pending update")),
  )
  .add(
    HttpApiEndpoint.post("experimental.settings.requestUpdate", "/api/experimental/settings/update", {
      payload: Schema.Struct({ version: Schema.String }),
      success: Schema.NullOr(Settings.ServiceUpdate),
      error: readErrors,
    }).annotateMerge(annotations("requestUpdate", "Install the offered update when active work finishes")),
  )
  .add(
    HttpApiEndpoint.get("experimental.settings.labs", "/api/experimental/settings/labs", {
      query: LocationQuery,
      success: Settings.Labs,
      error: readErrors,
    }).annotateMerge(locationQueryOpenApi).annotateMerge(annotations("labs", "List effective feature switches and their editable scope")),
  )
  .add(
    HttpApiEndpoint.patch("experimental.settings.setLab", "/api/experimental/settings/labs", {
      query: LocationQuery,
      payload: Schema.Struct({ key: Schema.String, enabled: Schema.Boolean, revision: Schema.String }),
      success: Settings.Labs,
      error: errors,
    }).annotateMerge(locationQueryOpenApi).annotateMerge(annotations("setLab", "Set one feature switch in its controlling configuration")),
  )
  .add(
    HttpApiEndpoint.get("experimental.settings.catalog", "/api/experimental/settings/catalog", {
      query: LocationQuery,
      success: Schema.Array(Settings.Field),
      error: readErrors,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(annotations("catalog", "List available configuration fields")),
  )
  .add(
    HttpApiEndpoint.get("experimental.settings.inspect", "/api/experimental/settings/inspect", {
      query: Schema.Struct({ ...LocationQuery.fields, scope: Settings.Scope }),
      success: Settings.Inspection,
      error: readErrors,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(annotations("inspect", "Inspect configuration sources and overrides")),
  )
  .add(
    HttpApiEndpoint.post("experimental.settings.checkRule", "/api/experimental/settings/check-rule", {
      query: LocationQuery,
      payload: Settings.RuleExample,
      success: Settings.RuleResult,
      error: readErrors,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(annotations("checkRule", "Check an example against configured rules without running a tool")),
  )
  .add(
    HttpApiEndpoint.post("experimental.settings.preview", "/api/experimental/settings/preview", {
      query: LocationQuery,
      payload: Settings.Change,
      success: Settings.Preview,
      error: errors,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(annotations("preview", "Preview a change to one setting")),
  )
  .add(
    HttpApiEndpoint.patch("experimental.settings.apply", "/api/experimental/settings/apply", {
      query: LocationQuery,
      payload: Settings.Change,
      success: Settings.Saved,
      error: errors,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(annotations("apply", "Save a versioned settings change")),
  )
  .annotateMerge(OpenApi.annotations({ title: "settings", description: "Location-scoped configuration editor." }))
