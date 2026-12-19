import { ConfigSettings } from "@opencode/core/config/settings"
import { Flag } from "@opencode/core/flag"
import { Marketplace } from "@opencode/core/marketplace"
import { ConflictError, InvalidRequestError, ServiceUnavailableError } from "@opencode/protocol/errors"
import { FSUtil } from "@opencode/util/fs-util"
import { Effect } from "effect"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { Api } from "../api"

const unavailable = () => new ServiceUnavailableError({ service: "marketplace", message: "Marketplace unavailable" })
const enabled = Flag.enabled("marketplace").pipe(
  Effect.flatMap((on) => (on ? Effect.void : Effect.fail(unavailable()))),
)

function failure(error: unknown) {
  if (error instanceof ConfigSettings.Rejected) {
    if (error.reason === "conflict")
      return new ConflictError({ message: "Extension already installed or configuration changed" })
    if (error.reason === "invalid") return new InvalidRequestError({ message: "Unknown or invalid recommendation" })
  }
  return unavailable()
}

export const MarketplaceHandler = HttpApiBuilder.group(Api, "server.marketplace", (handlers) =>
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    return handlers
      .handle("experimental.marketplace.list", () =>
        enabled.pipe(
          Effect.andThen(
            Marketplace.list().pipe(Effect.provideService(FSUtil.Service, fs), Effect.mapError(unavailable)),
          ),
        ),
      )
      .handle("experimental.marketplace.install", ({ payload }) =>
        enabled.pipe(
          Effect.andThen(
            Marketplace.install(payload.id).pipe(Effect.provideService(FSUtil.Service, fs), Effect.mapError(failure)),
          ),
          Effect.as(HttpApiSchema.NoContent.make()),
        ),
      )
  }),
)
