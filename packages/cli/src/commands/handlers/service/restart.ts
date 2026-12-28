import { EOL } from "os"
import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServiceWatchdog } from "../../../services/service-watchdog"
import { ServiceConfig } from "../../../services/service-config"

export default Runtime.handler(
  Commands.commands.service.commands.restart,
  Effect.fn("cli.service.restart")(function* () {
    const options = yield* ServiceConfig.options()
    const transport = yield* ServiceWatchdog.start(options, true)
    process.stdout.write(transport.url + EOL)
  }),
)
