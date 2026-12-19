import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { ConflictError, InvalidRequestError, ServiceUnavailableError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

const item = Schema.Struct({
  id: Schema.String,
  type: Schema.Literals(["skill", "plugin", "mcp"]),
  title: Schema.String,
  description: Schema.String,
  installed: Schema.Boolean,
}).annotate({ identifier: "Marketplace.Item" })

const description = "Experimental: may change without compatibility guarantees."

export const MarketplaceGroup = HttpApiGroup.make("server.marketplace")
  .add(
    HttpApiEndpoint.get("experimental.marketplace.list", "/api/experimental/marketplace", {
      query: LocationQuery,
      success: Schema.Array(item),
      error: ServiceUnavailableError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.marketplace.list",
          summary: "List server recommendations",
          description,
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("experimental.marketplace.install", "/api/experimental/marketplace/install", {
      query: LocationQuery,
      payload: Schema.Struct({ id: Schema.String }),
      success: HttpApiSchema.NoContent,
      error: [ConflictError, InvalidRequestError, ServiceUnavailableError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.marketplace.install",
          summary: "Install a recommendation for all projects on this server",
          description,
        }),
      ),
  )
  .annotateMerge(OpenApi.annotations({ title: "marketplace", description }))
