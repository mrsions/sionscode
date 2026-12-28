import { EOL } from "os"
import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServiceConfig } from "../../../services/service-config"
import { ServiceWatchdog } from "../../../services/service-watchdog"

export default Runtime.handler(
  Commands.commands.service.commands.start,
  Effect.fn("cli.service.start")(function* () {
    const options = yield* ServiceConfig.options()
    const token = process.env.SCODE_SERVICE_WATCHDOG
    if (token) return yield* ServiceWatchdog.monitor(options, token)
    const transport = yield* ServiceWatchdog.start(options)
    process.stdout.write(transport.url + EOL)
  }),
)
