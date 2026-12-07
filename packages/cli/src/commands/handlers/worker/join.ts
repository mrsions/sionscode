import { Effect } from "effect"
import { Worker } from "@opencode/core/machine/worker"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { CLI_NAME } from "../../../version"
import { directory, layer, lock } from "./common"

export default Runtime.handler(Commands.commands.worker.commands.join, (input) =>
  Effect.gen(function* () {
    const target = yield* directory(input.directory)
    yield* lock(target)
    yield* Worker.register(target, input.invitation, input.replace)
    const link = yield* Worker.connect(target)
    process.stdout.write(
      `Paired as ${link.machine}.\nRun '${CLI_NAME} worker run', or '${CLI_NAME} worker service install' on Linux/macOS.\n`,
    )
  }).pipe(Effect.scoped, Effect.provide(layer)),
)
