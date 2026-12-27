import { Location } from "@opencode/schema/location"
import { ModelMasking } from "@opencode/schema/model-masking"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { InvalidRequestError, ServiceUnavailableError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

export const MaskingGroup = HttpApiGroup.make("server.masking")
  .add(
    HttpApiEndpoint.get("experimental.masking.settings", "/api/experimental/masking/settings", {
      query: LocationQuery,
      success: Location.response(ModelMasking.Settings),
      error: [ServiceUnavailableError, InvalidRequestError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.masking.settings",
          summary: "List model masking rules without patterns",
          description:
            "List model masking rules without patterns. Experimental: may change without compatibility guarantees.",
        }),
      ),
    HttpApiEndpoint.patch("experimental.masking.configure", "/api/experimental/masking/configure", {
      query: LocationQuery,
      payload: ModelMasking.Update,
      success: Location.response(ModelMasking.Settings),
      error: [ServiceUnavailableError, InvalidRequestError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.masking.configure",
          summary: "Save ordered model masking rules",
          description: "Save ordered model masking rules. Experimental: may change without compatibility guarantees.",
        }),
      ),
    HttpApiEndpoint.post("experimental.masking.preview", "/api/experimental/masking/preview", {
      query: LocationQuery,
      payload: ModelMasking.Preview,
      success: Location.response(Schema.Struct({ masked: Schema.String })),
      error: [ServiceUnavailableError, InvalidRequestError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.masking.preview",
          summary: "Test rules without saving or contacting a model",
          description: "Experimental: may change without compatibility guarantees.",
        }),
      ),
    HttpApiEndpoint.get("experimental.masking.filter", "/api/experimental/masking/filter", {
      query: LocationQuery,
      success: Location.response(ModelMasking.Filter),
      error: [ServiceUnavailableError, InvalidRequestError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.masking.filter",
          summary: "Read the NSFW text filter and dictionary",
          description: "Experimental: may change without compatibility guarantees.",
        }),
      ),
    HttpApiEndpoint.patch("experimental.masking.configureFilter", "/api/experimental/masking/filter", {
      query: LocationQuery,
      payload: ModelMasking.Filter,
      success: Location.response(ModelMasking.Filter),
      error: [ServiceUnavailableError, InvalidRequestError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.masking.configureFilter",
          summary: "Save the NSFW text filter and dictionary",
          description: "Experimental: may change without compatibility guarantees.",
        }),
      ),
  )
  .annotateMerge(OpenApi.annotations({ title: "masking", description: "Experimental model masking." }))
