import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { Runtime } from "../../framework/runtime"
import { GeminiActionMemory } from "../../services/gemini-action-memory"
import { Commands } from "../commands"

export default Runtime.handler(
  Commands.commands.recall,
  Effect.fn("cli.recall")(function* ({ reference, number }) {
    const global = yield* Global.Service
    const dir = GeminiActionMemory.directory(global.data, process.cwd())
    const text = yield* Effect.tryPromise(() => GeminiActionMemory.recall(dir, reference, number))
    process.stdout.write(text + "\n")
  }),
)
