export * as ActionMemory from "./action-memory.js"

import { ToolFailure } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { ActionTrail } from "@opencode/util/action-trail"
import { Effect, Schema } from "effect"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { Permission } from "../permission.js"
import { SessionMessage } from "../session/message.js"
import { SessionSearch } from "../session/search.js"

/** The summary writer sees the original exchange. Supply short lookup cues beside it rather than
 * serializing the history again or inserting IDs into cacheable provider messages. */
export function prompt(messages: ReadonlyArray<SessionMessage.Info>, policy: ActionTrail.Policy = {}) {
  const start = messages.findLastIndex((message) => message.type === "compaction" && message.status === "completed") + 1
  const candidates = []
  for (const message of messages.slice(start)) {
    if (message.type !== "user" && message.type !== "assistant" && message.type !== "shell") continue
    const kind =
      message.type === "assistant" && message.content.some((part) => part.type === "tool") ? "tool" : message.type
    if (policy.kinds && !policy.kinds.includes(kind)) continue
    const cue =
      message.type === "user"
        ? message.text
        : message.type === "shell"
          ? message.command
          : message.content
              .map((part) =>
                part.type === "tool"
                  ? `${part.name} (${part.state.status}) ${JSON.stringify(part.state.input) ?? ""}`
                  : part.type === "text"
                    ? part.text
                    : "",
              )
              .filter(Boolean)
              .join(" ")
    if (cue.trim() && ActionTrail.matches(cue, policy))
      candidates.push(
        `${message.id} ${JSON.stringify(
          cue
            .trim()
            .replace(/\s+/g, " ")
            .slice(0, policy.cue_chars ?? 80),
        )}`,
      )
  }
  return [
    policy.instruction ?? ActionTrail.instruction,
    "For each action cite the matching original message IDs from these lookup cues or the previous trail. An action can cite several separate messages. Never invent an ID. Keep earlier consequential actions in order; details can be reopened with recall_action.",
    ...ActionTrail.landmarks(candidates, policy),
  ].join("\n")
}

export const Plugin = define({
  id: "sions.action-memory",
  effect: Effect.fn(function* (ctx) {
    const flags = yield* Flag.Service
    const permission = yield* Permission.Service
    const history = yield* SessionSearch.Service
    const config = yield* Config.Service
    yield* ctx.tool
      .transform((editor) => {
        if (!flags.current().action_memory.enabled) return
        editor.add({
          name: "recall_action",
          description:
            "Reopen original messages around an action trail reference in this session. For more context, pass an older/newer cursor and the corresponding before/after direction.",
          input: Schema.Struct({
            messageID: SessionMessage.ID,
            direction: Schema.optionalKey(Schema.Literals(["around", "before", "after"])),
          }),
          output: SessionSearch.ReadOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: "recall_action",
                resources: [context.sessionID],
                save: ["*"],
                ...Permission.invocation(context),
              })
              let limit = 3
              for (const entry of yield* config.entries())
                if (entry.type === "document") limit = entry.info.compaction?.action_memory?.recall_messages ?? limit
              const output = yield* history.read({ ...input, sessionID: context.sessionID, full: true, limit })
              return { output }
            }).pipe(Effect.mapError((error) => new ToolFailure({ message: error.message, error }))),
        })
      })
      .pipe(Effect.orDie)
  }),
})
