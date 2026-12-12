export * as ClaudeAISDK from "./aisdk.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ExecutionProxy } from "@opencode/util/execution-proxy"
import { Effect, RcMap } from "effect"
import { Flag } from "../../../flag.js"
import { ClaudeAccounts } from "./claude/accounts.js"
import { ClaudeQueryOptions } from "./claude/query-options.js"
import type { ClaudeSessions } from "./claude/sessions.js"
import { ClaudeAgentLanguageModel } from "./language-model/claude-agent-language-model.js"
import { ClaudeProvider } from "./provider.js"

export const register = Effect.fn("ClaudeAISDK.register")(function* (
  ctx: Context,
  sessions: ClaudeSessions.Interface,
  env: () => NodeJS.ProcessEnv,
) {
  const flags = yield* Flag.Service
  const proxies = yield* RcMap.make({
    idleTimeToLive: "5 minutes",
    lookup: (upstream: string) =>
      Effect.acquireRelease(
        Effect.tryPromise(() => ExecutionProxy.start(upstream)),
        (proxy) => Effect.promise(proxy.close),
      ),
  })
  const context = yield* Effect.context<never>()
  const run = Effect.runPromiseWith(context)
  const accounts = ClaudeAccounts.make({ sessions, storage: ctx.storage })
  yield* ctx.aisdk.hook(
    "sdk",
    (evt) =>
      Effect.sync(() => {
        if (evt.package !== ClaudeProvider.PACKAGE) return
        // opencode spreads the model's settings into options, next to the configured headers and body
        const connection = ClaudeQueryOptions.connectionEnv({
          settings: evt.options,
          headers: evt.options.headers,
          body: evt.options.body,
        })
        const configDirs = ClaudeQueryOptions.configDirs(evt.options.configDir)
        const dependencies: ClaudeAgentLanguageModel.Dependencies = {
          run: (request, signal) => {
            if (!flags.current().execution_proxy.enabled) return run(accounts.run(request, configDirs), { signal })
            const upstream = connection.ANTHROPIC_BASE_URL ?? env().ANTHROPIC_BASE_URL ?? "https://api.anthropic.com"
            return run(
              Effect.scoped(
                Effect.gen(function* () {
                  const proxy = yield* RcMap.get(proxies, upstream)
                  yield* accounts.run(
                    {
                      ...request,
                      connection: { ...connection, ANTHROPIC_BASE_URL: proxy.baseURL },
                    },
                    configDirs,
                  )
                }),
              ),
              { signal },
            )
          },
        }
        evt.sdk = {
          languageModel: (modelID: string) => new ClaudeAgentLanguageModel.Model(modelID, dependencies, connection),
        }
      }),
    { providerID: ClaudeProvider.ID },
  )
})
