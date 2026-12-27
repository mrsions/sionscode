export * as CodexRelayTool from "./codex-relay.js"

import { SystemPart, ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Schema, Stream } from "effect"
import { Flag } from "../../flag.js"
import { Model } from "../../model.js"
import { toolFailure } from "../runtime.js"

export const Plugin = {
  id: "sions.tool.codex-relay",
  effect: Effect.fn("CodexRelayTool.Plugin")(function* (ctx: Context) {
    const flags = yield* Flag.Service
    const models = yield* Model.Service
    const enabled = () => flags.current().codex2scode.enabled
    yield* flags.changes().pipe(
      Stream.filter((changed) => changed.has("codex2scode")),
      Stream.runForEach(() => ctx.tool.reload()),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* ctx.session.hook("context", (event) =>
      Effect.sync(() => {
        if (!enabled() || !event.messages.some((message) => message.metadata?.codex2scode === true)) return
        event.system.push(
          SystemPart.make(
            "This session receives prompts from Codex. If the user requests a different model for this work, use tools.opencode.models to find the requested chat model, then call tools.opencode.session.switch_model before doing the work. Mentioning a model as the subject of a question is not a request to switch.",
          ),
        )
      }),
    )
    yield* ctx.tool
      .transform((editor) => {
        if (!enabled()) return
        editor.add({
          name: "switch_model",
          options: { namespace: "opencode.session", codemode: true },
          description:
            "Switch this Codex relay session to the chat model requested by the user, starting with the next step.",
          input: Schema.Struct({
            model: Schema.String.annotate({ description: "providerID/modelID or providerID/modelID#variant" }),
          }),
          output: Schema.String,
          execute: ({ model }, { sessionID }) =>
            Effect.gen(function* () {
              const session = yield* ctx.session.get({ sessionID })
              if (!enabled() || typeof session.metadata?.codex2scode !== "string")
                return yield* new ToolFailure({
                  message: "Model switching is available only in enabled Codex relay sessions.",
                })
              const ref = yield* Model.resolveRef(models, model).pipe(
                Effect.mapError((error) => new ToolFailure({ message: error.reason })),
              )
              yield* ctx.session.switchModel({ sessionID, model: ref })
              return { output: `Continuing with ${model}.` }
            }).pipe(Effect.mapError(toolFailure("Unable to switch the Codex relay model"))),
        })
      })
      .pipe(Effect.orDie)
  }),
}
