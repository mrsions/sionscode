export * as ActionMemory from "./action-memory.js"

import { ToolFailure } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { Session } from "@opencode/schema/session"
import { ActionTrail } from "@opencode/util/action-trail"
import { Effect, Schema } from "effect"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { Permission } from "../permission.js"
import { ActionSearch } from "../session/action-search.js"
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
          name: "search_actions",
          description:
            "Search work across sessions of this project. Search by task ID, title or evidence. Steps are chronological per task or request. Task status describes the plan only; reported steps are assistant claims. Use task.source or a step's messageID for recall, never a task ID. Failures may link to nearby edits (precedingChange, followingChange) and a repeated command (recheck) by zero-based position in steps. Check exit codes and reported outcomes; a completed edit alone does not prove a fix. Reopen the source with recall_action({sessionID, messageID}).",
          input: ActionSearch.Input,
          output: ActionSearch.Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: "search_actions",
                resources: [context.sessionID],
                save: ["*"],
                ...Permission.invocation(context),
              })
              const output = yield* history
                .actions(context.sessionID, input)
                .pipe(Effect.provideService(Flag.Service, flags))
              return { output }
            }).pipe(Effect.mapError((error) => new ToolFailure({ message: error.message, error }))),
        })
        editor.add({
          name: "recall_action",
          description:
            "Reopen original messages around a source ID. Defaults to this session; pass sessionID from search_actions for another session of this project. For more context, pass an older/newer cursor and the corresponding before/after direction.",
          input: Schema.Struct({
            sessionID: Schema.optionalKey(Session.ID),
            messageID: SessionMessage.ID,
            direction: Schema.optionalKey(Schema.Literals(["around", "before", "after"])),
          }),
          output: SessionSearch.ReadOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              const sessionID = input.sessionID ?? context.sessionID
              yield* permission.assert({
                action: "recall_action",
                resources: [sessionID],
                save: ["*"],
                ...Permission.invocation(context),
              })
              let limit = 3
              for (const entry of yield* config.entries())
                if (entry.type === "document") limit = entry.info.compaction?.action_memory?.recall_messages ?? limit
              const output = yield* history.recall(context.sessionID, { ...input, sessionID, full: true, limit })
              return { output }
            }).pipe(Effect.mapError((error) => new ToolFailure({ message: error.message, error }))),
        })
      })
      .pipe(Effect.orDie)
  }),
})
