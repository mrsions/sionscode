import type { HttpServerRequest } from "effect/http"

const CAPABILITIES_HEADER = "x-opencode-capabilities"
const MEDIA_URI_CAPABILITY = "experimental-media-uri"

/**
 * Whether the client opted into `media:` refs. The session's own location decides whether its stored media is
 * actually left as refs (`experimental.media_blob`), so this only picks which read to call.
 */
export const wantsMediaRefs = (request: HttpServerRequest.HttpServerRequest) =>
  hasCapability(request, MEDIA_URI_CAPABILITY)

export const wantsToolDisplay = (request: HttpServerRequest.HttpServerRequest) =>
  hasCapability(request, "experimental-tool-display")

function hasCapability(request: HttpServerRequest.HttpServerRequest, capability: string) {
  return (
    request.headers[CAPABILITIES_HEADER]?.split(",").some((token) => token.trim().toLowerCase() === capability) ?? false
  )
}
