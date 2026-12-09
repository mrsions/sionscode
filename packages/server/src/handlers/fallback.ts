import { AccountUsage } from "@opencode/core/account-usage"
import { FallbackSettings } from "@opencode/core/fallback-settings"
import { Flag } from "@opencode/core/flag"
import { InvalidRequestError, ServiceUnavailableError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"

const enabled = Effect.gen(function* () {
  const flags = yield* Flag.Service
  if (!(yield* flags.enabled("model_fallback")))
    return yield* new ServiceUnavailableError({ service: "model_fallback", message: "Enable model fallback in Labs" })
})

export const FallbackHandler = HttpApiBuilder.group(Api, "server.fallback", (handlers) =>
  handlers
    .handle("experimental.fallback.settings", () =>
      response(
        Effect.gen(function* () {
          yield* enabled
          const settings = yield* FallbackSettings.Service
          return yield* settings.get(true)
        }),
      ),
    )
    .handle("experimental.fallback.configure", ({ payload }) =>
      response(
        Effect.gen(function* () {
          yield* enabled
          const settings = yield* FallbackSettings.Service
          return yield* settings.update(payload).pipe(Effect.mapError((error) => new InvalidRequestError({ message: error.message })))
        }),
      ),
    )
    .handle("experimental.fallback.refresh", () =>
      response(
        Effect.gen(function* () {
          yield* enabled
          const settings = yield* FallbackSettings.Service
          return yield* settings.refresh()
        }),
      ),
    )
    .handle("experimental.fallback.usage", ({ params }) =>
      response(
        Effect.gen(function* () {
          yield* enabled
          const usage = yield* AccountUsage.Service
          return yield* usage.get(params.credentialID)
        }),
      ),
    ),
)
