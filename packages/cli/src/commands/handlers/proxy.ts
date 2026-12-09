import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { ExecutionProxy } from "@opencode/util/execution-proxy"
import { Global } from "@opencode/util/global"
import { GeminiActionMemory } from "../../services/gemini-action-memory"
import { CLI_NAME } from "../../version"
import { Effect } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { Runtime } from "../../framework/runtime"
import { ServerConnection } from "../../services/server-connection"
import { Commands } from "../commands"

const route = (base: string, edit?: ReturnType<typeof GeminiActionMemory.editor>, maxBytes?: number) =>
  Effect.acquireRelease(
    Effect.tryPromise(() => ExecutionProxy.start(base, edit, maxBytes)),
    (proxy) => Effect.promise(proxy.close),
  )

export default Runtime.handler(
  Commands.commands.proxy,
  Effect.fn("cli.proxy")(
    function* ({ client, args }) {
      const { endpoint } = yield* ServerConnection.resolve()
      const api = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
      const flags = yield* Effect.tryPromise(() =>
        api.experimental.flag.get({ location: { directory: process.cwd() } }),
      )
      if (!flags.data.execution_proxy)
        return yield* Effect.fail(new Error("Enable execution_proxy in Settings → Labs first"))
      if (process.env.GOOGLE_GENAI_USE_VERTEXAI === "true")
        return yield* Effect.fail(
          new Error("The Gemini execution proxy supports Google login and Gemini API keys; Vertex AI is not supported"),
        )
      // Google login and API-key mode use different transports. Do not point a Code Assist token at an API gateway.
      const global = yield* Global.Service
      const settings: GeminiActionMemory.Settings = {}
      if (flags.data.action_memory) {
        const entries = yield* Effect.tryPromise(() => api.config.get({ location: { directory: process.cwd() } }))
        for (const entry of entries) {
          if (entry.type !== "document" || !entry.info.compaction) continue
          const config = entry.info.compaction
          settings.action_memory = { ...settings.action_memory, ...config.action_memory }
          settings.gemini = { ...settings.gemini, ...config.gemini }
          settings.max_output_tokens = config.summary?.max_output_tokens ?? settings.max_output_tokens
        }
      }
      const edit = flags.data.action_memory
        ? GeminiActionMemory.editor(GeminiActionMemory.directory(global.data, process.cwd()), CLI_NAME, settings)
        : undefined
      const assist = yield* route(
        process.env.CODE_ASSIST_ENDPOINT ?? "https://cloudcode-pa.googleapis.com",
        edit,
        settings.gemini?.max_edit_bytes,
      )
      const gemini = yield* route(
        process.env.GOOGLE_GEMINI_BASE_URL ?? "https://generativelanguage.googleapis.com",
        edit,
        settings.gemini?.max_edit_bytes,
      )
      const env: Record<string, string> = {
        CODE_ASSIST_ENDPOINT: assist.baseURL,
        GOOGLE_GEMINI_BASE_URL: gemini.baseURL,
      }
      // A base URL alone selects gateway auth on recent Gemini CLIs. Preserve personal Google login by default.
      if (!process.env.GEMINI_API_KEY && !process.env.GOOGLE_GEMINI_BASE_URL) env.GOOGLE_GENAI_USE_GCA = "true"
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(
        ChildProcess.make(client, args, {
          env,
          extendEnv: true,
          detached: false,
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit",
        }),
      )
      process.exitCode = yield* child.exitCode
    },
    Effect.scoped,
    Effect.provide(LayerNode.compile(CrossSpawnSpawner.node)),
  ),
)
