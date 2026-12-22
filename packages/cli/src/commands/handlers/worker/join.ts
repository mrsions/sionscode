import { Effect } from "effect"
import { CliNode } from "@opencode/sdk/internal/cli/node"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { CLI_NAME } from "../../../version"
import { directory, layer, lock } from "./common"

export default Runtime.handler(Commands.commands.worker.commands.join, (input) =>
  Effect.gen(function* () {
    const target = yield* directory(input.directory)
    yield* lock(target)
    const machine = yield* CliNode.joinWorker({
      directory: target,
      invitation: input.invitation,
      replace: input.replace,
    })
    process.stdout.write(
      `Paired as ${machine}.\nRun '${CLI_NAME} worker run', or '${CLI_NAME} worker service install' on Linux/macOS.\n`,
    )
  }).pipe(Effect.scoped, Effect.provide(layer)),
)
