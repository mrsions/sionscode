import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { WorkerService } from "../../../services/worker-service"
import { directory, layer } from "./common"

export default Runtime.handler(Commands.commands.worker.commands.service, (input) =>
  Effect.gen(function* () {
    const target = yield* directory(input.directory)
    yield* WorkerService.manage(input.action, target)
  }).pipe(Effect.scoped, Effect.provide(layer)),
)
