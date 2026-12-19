import { Effect } from "effect"
import { CliNode } from "@opencode/sdk/internal/cli/node"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { OPENCODE_VERSION } from "../../../version"
import { directory, layer, lock } from "./common"

export default Runtime.handler(Commands.commands.worker.commands.run, (input) =>
  Effect.gen(function* () {
    const target = yield* directory(input.directory)
    yield* lock(target)
    yield* CliNode.runWorker({
      directory: target,
      version: OPENCODE_VERSION,
      report: (message) => process.stderr.write(message + "\n"),
    })
  }).pipe(Effect.scoped, Effect.provide(layer)),
)
