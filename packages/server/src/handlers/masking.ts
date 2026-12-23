import { MaskingSettings } from "@opencode/core/masking-settings"
import { InvalidRequestError, ServiceUnavailableError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"

const enabled = Effect.gen(function* () {
  const settings = yield* MaskingSettings.Service
  if (!(yield* settings.enabled.pipe(Effect.mapError(invalid))))
    return yield* new ServiceUnavailableError({ service: "model_masking", message: "Enable model masking in Labs" })
  return settings
})

const invalid = (error: MaskingSettings.Invalid) => new InvalidRequestError({ message: error.code })

export const MaskingHandler = HttpApiBuilder.group(Api, "server.masking", (handlers) =>
  handlers
    .handle("experimental.masking.settings", () =>
      response(enabled.pipe(Effect.flatMap((settings) => settings.get.pipe(Effect.mapError(invalid))))),
    )
    .handle("experimental.masking.configure", ({ payload }) =>
      response(enabled.pipe(Effect.flatMap((settings) => settings.update(payload).pipe(Effect.mapError(invalid))))),
    )
    .handle("experimental.masking.preview", ({ payload }) =>
      response(enabled.pipe(Effect.flatMap((settings) => settings.preview(payload).pipe(Effect.mapError(invalid))))),
    ),
)
