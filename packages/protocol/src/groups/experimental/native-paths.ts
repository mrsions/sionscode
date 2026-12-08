import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiSchema, OpenApi } from "effect/http-api"
import { ServiceUnavailableError } from "../../errors.js"

export const NativePathsEndpoint = HttpApiEndpoint.post("nativePaths.open", "/api/experimental/native-paths/open", {
  payload: Schema.Struct({
    path: Schema.String,
    reveal: Schema.optional(Schema.Boolean),
    machine: Schema.optionalKey(Schema.String),
  }),
  success: HttpApiSchema.NoContent,
  error: [ServiceUnavailableError],
}).annotateMerge(
  OpenApi.annotations({
    identifier: "experimental.nativePaths.open",
    summary: "Open a local file or folder in the operating system",
    description: "Experimental: may change without compatibility guarantees.",
  }),
)
