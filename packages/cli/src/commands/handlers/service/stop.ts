import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServiceConfig } from "../../../services/service-config"
import { ServiceWatchdog } from "../../../services/service-watchdog"

export default Runtime.handler(
  Commands.commands.service.commands.stop,
  Effect.fn("cli.service.stop")(function* () {
    yield* ServiceWatchdog.stop({ file: yield* ServiceConfig.registrationFile() })
  }),
)
