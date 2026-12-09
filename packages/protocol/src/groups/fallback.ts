import { Location } from "@opencode/schema/location"
import { Credential } from "@opencode/schema/credential"
import { ModelFallback } from "@opencode/schema/model-fallback"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { InvalidRequestError, ServiceUnavailableError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

export const FallbackGroup = HttpApiGroup.make("server.fallback")
  .add(
    HttpApiEndpoint.get("experimental.fallback.settings", "/api/experimental/fallback/settings", {
      query: LocationQuery,
      success: Location.response(ModelFallback.Settings),
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.fallback.settings",
          summary: "Get model fallback settings",
          description: "Get model fallback settings. Experimental: may change without compatibility guarantees.",
        }),
      ),
    HttpApiEndpoint.patch("experimental.fallback.configure", "/api/experimental/fallback/configure", {
      query: LocationQuery,
      payload: ModelFallback.Update,
      success: Location.response(ModelFallback.Settings),
      error: [ServiceUnavailableError, InvalidRequestError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.fallback.configure",
          summary: "Update model or account order and the write-only benchmark key",
          description:
            "Update model or account order and the write-only benchmark key. Experimental: may change without compatibility guarantees.",
        }),
      ),
    HttpApiEndpoint.post("experimental.fallback.refresh", "/api/experimental/fallback/refresh", {
      query: LocationQuery,
      payload: Schema.Struct({}),
      success: Location.response(ModelFallback.Settings),
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.fallback.refresh",
          summary: "Check the benchmark key and refresh Artificial Analysis data",
          description:
            "Check the benchmark key and refresh Artificial Analysis data. Experimental: may change without compatibility guarantees.",
        }),
      ),
    HttpApiEndpoint.get("experimental.fallback.usage", "/api/experimental/fallback/usage/:credentialID", {
      query: LocationQuery,
      params: { credentialID: Credential.ID },
      success: Location.response(ModelFallback.Allowance),
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.fallback.usage",
          summary: "Get usage windows for a connected account",
          description:
            "Get usage windows for a connected account. Experimental: may change without compatibility guarantees.",
        }),
      ),
  )
  .annotateMerge(OpenApi.annotations({ title: "fallback", description: "Experimental model and account fallback." }))
