import { OpenCode } from "@opencode/client/promise"
import { Service } from "@opencode/client/effect/service"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Effect, Schema } from "effect"
import { ChildProcess } from "effect/process"
import os from "node:os"
import path from "node:path"
import { text } from "node:stream/consumers"
import { configure } from "../../codex-relay/install"
import { handle, Hook } from "../../codex-relay/relay"
import { Runtime } from "../../framework/runtime"
import { waitForPlugins } from "../../services/plugin-startup"
import { ServerConnection } from "../../services/server-connection"
import { errorMessage } from "../../util/error"
import { Commands } from "../commands"

export default Runtime.handler(
  Commands.commands.codex2scode,
  Effect.fn("cli.codex2scode")(
    function* ({ action }) {
      if (action !== "hook") {
        const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex")
        yield* Effect.tryPromise(() => configure(home, action === "install"))
        console.log(
          action === "install"
            ? `${home}: Codex를 다시 열어 /hooks에서 scode 훅을 신뢰하고 scode 설정 → Labs에서 codex2scode를 켜세요.`
            : `${home}: codex2scode 훅을 제거했습니다.`,
        )
        return
      }
      const global = yield* Global.Service
      const runner = yield* AppProcess.Service
      const context = yield* Effect.context<Effect.Services<ReturnType<typeof ServerConnection.resolve>>>()
      const connect = () =>
        Effect.runPromiseWith(context)(
          Effect.gen(function* () {
            const server = yield* ServerConnection.resolve()
            if (server.standalone)
              return yield* Effect.fail(new Error("codex2scode에는 공유 scode 서비스가 필요합니다."))
            return OpenCode.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) })
          }),
        )
      const event = yield* Effect.tryPromise(async () =>
        Schema.decodeUnknownSync(Hook)(JSON.parse(await text(process.stdin))),
      )
      const output = yield* Effect.tryPromise(() =>
        handle(event, {
          directory: path.join(global.state, "codex2scode"),
          connect,
          models: async (client, directory) => {
            await Effect.runPromise(waitForPlugins(client, directory))
            return (await client.model.list({ location: { directory }, types: ["chat"] })).data
          },
          queue: (thread, message) =>
            Effect.runPromise(
              runner
                .run(ChildProcess.make("codex", ["queue", "--thread", thread, "--message", message]), {
                  timeout: "15 seconds",
                })
                .pipe(Effect.flatMap(AppProcess.requireSuccess), Effect.asVoid),
            ),
        }).catch((error: unknown) => {
          // A non-zero hook exit can be advisory. Explicitly block so a routing error never runs the original task in Codex.
          if (event.hook_event_name === "UserPromptSubmit" || event.hook_event_name === "Stop")
            return { decision: "block", reason: `codex2scode: ${errorMessage(error)}` }
          throw error
        }),
      )
      process.stdout.write(JSON.stringify(output) + "\n")
    },
    Effect.provide(LayerNode.compile(AppProcess.node)),
  ),
)
