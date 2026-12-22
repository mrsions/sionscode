export * as ActionMemory from "./action-memory.js"

import { ToolFailure } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { Session } from "@opencode/schema/session"
import { ActionTrail } from "@opencode/util/action-trail"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Effect, Option, Schema } from "effect"
import path from "node:path"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { Permission } from "../permission.js"
import { Shell } from "../shell.js"
import { ToolOutput } from "../tool-output.js"
import { ActionOutput } from "../session/action-output.js"
import { FoldPolicy } from "../session/fold-policy.js"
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
    const shell = yield* Effect.serviceOption(Shell.Service)
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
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
              const settings = yield* FoldPolicy.read(config, flags)
              if (settings.depth < 2 || !output.actions.length) return { output }
              const paths = new Map<string, { nodeID: string; level: number; title: string }[]>()
              for (const id of new Set(output.actions.map((item) => item.sessionID))) {
                const parents = yield* history.parents(context.sessionID, id, settings)
                const byChild = new Map(
                  parents.flatMap((parent) => parent.children.map((child) => [child.id, parent] as const)),
                )
                for (const parent of parents) {
                  if (parent.level !== 2) continue
                  const path = []
                  for (let node: typeof parent | undefined = parent; node; node = byChild.get(node.id))
                    path.unshift({ nodeID: node.id, level: node.level, title: node.topic })
                  for (const child of parent.children) if (child.task) paths.set(child.task.id, path)
                }
              }
              return {
                output: {
                  actions: output.actions.map((action) => {
                    const path = action.task && paths.get(action.task.id)
                    return path ? { ...action, path } : action
                  }),
                },
              }
            }).pipe(Effect.mapError((error) => new ToolFailure({ message: error.message, error }))),
        })
        const pages = flags.current().hcm_v2.enabled
        const recall = Schema.Struct({
          sessionID: Schema.optionalKey(Session.ID),
          nodeID: Schema.optionalKey(Schema.String),
          messageID: Schema.optionalKey(SessionMessage.ID),
          direction: Schema.optionalKey(Schema.Literals(["around", "before", "after"])),
        })
        const paged = Schema.Struct({ ...recall.fields, range: Schema.optionalKey(ActionOutput.Range) })
        editor.add({
          name: "recall_action",
          description:
            "Reopen original messages around a source ID. Defaults to this session; pass sessionID from search_actions for another session of this project. Alternatively pass sessionID and nodeID from an action path to retrieve direct children only. For more context, pass an older/newer cursor and the corresponding before/after direction." +
            (pages
              ? ` For a failure, start with messageID and range: ${JSON.stringify(ActionOutput.failureRange(1))}. Calls are 1-based. For raw pages use range: {call: 1, offset: 0}, then next as offset (UTF-8 bytes, max 6144 per page).`
              : ""),
          input: pages ? paged : recall,
          output: Schema.Union([SessionSearch.ReadOutput, ActionSearch.Children, ActionOutput.Page]),
          execute: (input: typeof paged.Type, context) =>
            Effect.gen(function* () {
              const sessionID = input.sessionID ?? context.sessionID
              yield* permission.assert({
                action: "recall_action",
                resources: [sessionID],
                save: ["*"],
                ...Permission.invocation(context),
              })
              if (input.range) {
                if (
                  !input.messageID ||
                  input.nodeID ||
                  input.direction ||
                  (input.range.aroundError && input.range.offset !== undefined)
                )
                  return yield* new ToolFailure({
                    message:
                      "Use messageID and range with either offset or aroundError. / messageID와 range를 지정하고 offset과 aroundError 중 하나만 사용하세요.",
                  })
                const unavailable = { output: { status: "unavailable", offset: 0, text: "" } } as const
                if (!(yield* flags.enabled("hcm_v2")) || !(yield* flags.enabled("action_memory"))) return unavailable
                const source = yield* history.original(context.sessionID, sessionID, input.messageID)
                if (source?.type !== "assistant") return unavailable
                const part = source.content.filter((item) => item.type === "tool")[input.range.call - 1]
                if (!part || (part.state.status !== "completed" && part.state.status !== "error")) return unavailable
                if (part.state.metadata?.truncated) {
                  const owner = { sessionID, messageID: source.id, callID: part.id }
                  if (part.name === "shell" && Option.isSome(shell))
                    return { output: yield* ActionOutput.shell(shell.value, owner, input.range) }
                  const output = yield* ActionOutput.retained(
                    fs,
                    path.join(global.data, ToolOutput.DIRECTORY),
                    owner,
                    part.state.metadata.actionOutput,
                    input.range,
                  )
                  return { output }
                }
                const text =
                  part.state.status === "error"
                    ? part.state.error.message
                    : part.state.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n")
                return { output: ActionOutput.page(Buffer.from(text), input.range) }
              }
              if (input.nodeID !== undefined) {
                if (!input.sessionID || input.messageID || input.direction)
                  return yield* new ToolFailure({ message: "Use sessionID and nodeID alone to read children." })
                const settings = yield* FoldPolicy.read(config, flags)
                const parents = yield* history.parents(context.sessionID, sessionID, settings)
                const node = parents.find((parent) => parent.id === input.nodeID)
                if (!node) return yield* new ToolFailure({ message: "Action memory node unavailable." })
                return {
                  output: {
                    sessionID,
                    nodeID: node.id,
                    children: node.children.map((child) => ({
                      nodeID: child.id,
                      level: node.level - 1,
                      title: child.topic,
                      status: child.task?.status ?? child.fold.status,
                      summary: child.fold.replacement,
                      ...(child.task ? { taskID: child.task.id, sourceIDs: child.fold.sourceIDs } : {}),
                    })),
                  },
                }
              }
              if (!input.messageID)
                return yield* new ToolFailure({ message: "Provide messageID or sessionID and nodeID." })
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
