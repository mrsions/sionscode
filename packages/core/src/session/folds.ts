export * as SessionFolds from "./folds.js"

import { createHash } from "node:crypto"
import { ContextUsage } from "@opencode/schema/context-usage"
import type { ConfigCompaction } from "@opencode/schema/config/compaction"
import { Provider } from "@opencode/schema/provider"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { ActionTrail } from "@opencode/util/action-trail"
import { and, eq, isNotNull, isNull } from "drizzle-orm"
import { Clock, Context, DateTime, Effect, Layer } from "effect"
import { Bus } from "../bus.js"
import { Config } from "../config.js"
import { Database } from "../database/database.js"
import { aiClient } from "../effect/app-node-platform.js"
import { Flag } from "../flag.js"
import { Model } from "../model.js"
import { Token } from "../util/token.js"
import type { SessionContext } from "./context.js"
import { SessionEvent } from "./event.js"
import { FoldDraft } from "./fold-draft.js"
import type { SessionMessage } from "./message.js"
import { SessionModelRequest } from "./model-request.js"
import { SessionRunnerModel } from "./runner/model.js"
import type { SessionSchema } from "./schema.js"
import { SessionFoldTable } from "./sql.js"

type Saved = typeof SessionFoldTable.$inferSelect
type Messages = readonly SessionMessage.Info[]
type Range = { fold: ContextUsage.Fold; fingerprint: string }
type Policy = Partial<ConfigCompaction.ActionMemory>

/** A tool call and its result live on the same assistant row and can only be replaced together. */
function action(message: SessionMessage.Info, policy: Policy) {
  if (message.type !== "assistant" || message.time.completed === undefined || message.error) return
  if (!message.content.some((part) => part.type === "tool")) return
  const lines: string[] = []
  const source: string[] = []
  const size = policy.cue_chars ?? 160
  for (const part of message.content) {
    if (part.type === "reasoning") continue
    if (part.type === "text") {
      source.push(part.text)
      if (size && part.text.trim()) lines.push(ActionTrail.excerpt(part.text, size))
      continue
    }
    const state = part.state
    if (state.status !== "completed" && state.status !== "error") return
    if (state.content?.some((item) => item.type !== "text")) return
    const input = JSON.stringify(state.input)
    const output =
      state.status === "error"
        ? state.error.message
        : state.content.map((item) => (item.type === "text" ? item.text : "")).join("\n")
    source.push(part.name, input, output)
    lines.push(
      size
        ? `${part.name} ${ActionTrail.excerpt(input, size)} → ${state.status}: ${ActionTrail.excerpt(output, size)}`
        : `${part.name}: ${state.status}`,
    )
  }
  const raw = source.join("\n")
  if (!ActionTrail.matches(raw, policy) || (policy.kinds && !policy.kinds.includes("tool"))) return
  return { id: message.id, text: lines.join("\n"), raw, tokens: Token.estimate(raw) }
}

const fingerprint = (messages: Messages) => {
  const hash = createHash("sha256")
  for (const message of messages) hash.update(JSON.stringify(message))
  return hash.digest("hex")
}

/** Pure planner shared by the inspector and primary requests. Replays only exact contiguous source revisions. */
export function plan(messages: Messages, saved: readonly Saved[], policy: Policy) {
  const ranges: Range[] = []
  const archived: ContextUsage.Fold[] = []
  const index = new Map(messages.map((message, i) => [message.id, i]))
  const recent = messages
    .filter((m) => m.type === "assistant" || m.type === "user" || m.type === "shell")
    .slice(-(policy.protect_messages ?? 4))[0]
  const boundary = recent ? index.get(recent.id)! : 0
  const claimed = new Set<SessionMessage.ID>()
  for (const row of saved) {
    const draft = row.time_applied === null
    if (draft && (!policy.precompute || row.preparation_key !== JSON.stringify(policy))) continue
    const at = index.get(row.first_id)
    const slice = at === undefined ? [] : messages.slice(at, at + row.source_ids.length)
    const matches = slice.length === row.source_ids.length && slice.every((msg, i) => msg.id === row.source_ids[i])
    const valid =
      matches &&
      at !== undefined &&
      at + slice.length <= boundary &&
      !slice.some((message) => claimed.has(message.id)) &&
      fingerprint(slice) === row.fingerprint
    const fold: ContextUsage.Fold = {
      status: valid ? (draft ? "prepared" : "applied") : "archived",
      sourceIDs: row.source_ids,
      replacement: row.replacement,
      originalTokens: row.original_tokens,
      replacementTokens: Token.estimate(row.replacement),
      appliedAt: row.time_applied ?? undefined,
    }
    if (!valid) {
      if (!draft) archived.push(fold)
      continue
    }
    ranges.push({ fold, fingerprint: row.fingerprint })
    for (const id of row.source_ids) claimed.add(id)
  }
  let batch: NonNullable<ReturnType<typeof action>>[] = []
  function flush() {
    if (!batch.length) return
    const entries = batch
    batch = []
    const sourceIDs = entries.map((entry) => entry.id)
    const originalTokens = entries.reduce((sum, entry) => sum + entry.tokens, 0)
    const replacement = [
      "[Folded actions — historical record. Use recall_action with a source ID for the original.]",
      ...entries.map((entry) => `${entry.id}: ${entry.text}`),
    ].join("\n")
    const replacementTokens = Token.estimate(replacement)
    if (originalTokens - replacementTokens < (policy.min_saved_tokens ?? 512)) return
    const start = index.get(sourceIDs[0]!)!
    ranges.push({
      fold: { sourceIDs, status: "candidate", originalTokens, replacementTokens, replacement },
      fingerprint: fingerprint(messages.slice(start, start + entries.length)),
    })
  }
  for (const message of messages.slice(0, boundary)) {
    const item = !claimed.has(message.id) && action(message, policy)
    if (!item) {
      flush()
      continue
    }
    batch.push(item)
    if (batch.length >= (policy.range_messages ?? 3)) flush()
  }
  flush()
  ranges.sort((a, b) => index.get(a.fold.sourceIDs[0]!)! - index.get(b.fold.sourceIDs[0]!)!)
  return { ranges, archived, protectedFrom: recent?.id }
}

function replace(messages: Messages, ranges: readonly Range[]) {
  const start = new Map(ranges.map(({ fold }) => [fold.sourceIDs[0], fold]))
  const output: SessionMessage.Info[] = []
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!
    const fold = start.get(message.id)
    if (!fold) {
      output.push(message)
      continue
    }
    output.push({ type: "synthetic", id: message.id, time: message.time, text: fold.replacement })
    i += fold.sourceIDs.length - 1
  }
  return output
}

export interface Interface {
  /** Prepare at most one range during idle time. Never wait for this on a primary request. */
  readonly prepareDraft: <E>(load: Effect.Effect<SessionContext.Loaded, E>) => Effect.Effect<void, E>
  readonly project: (
    id: SessionSchema.ID,
    messages: Messages,
    mode: "primary" | "replay",
  ) => Effect.Effect<{
    messages: Messages
    invalidateMeasurement?: boolean
  }>
  readonly inspect: (id: SessionSchema.ID, messages: Messages) => Effect.Effect<ContextUsage.Info>
}

export class Service extends Context.Service<Service, Interface>()("@sions/SessionFolds") {}
const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const config = yield* Config.Service
    const flags = yield* Flag.Service
    const write = yield* FoldDraft.writer
    const preparing = new Set<SessionSchema.ID>()
    const updated = (sessionID: SessionSchema.ID) =>
      bus.publish(SessionEvent.FoldsUpdated, { sessionID }).pipe(Effect.asVoid)
    const settings = Effect.fnUntraced(function* () {
      let policy: Policy = {}
      for (const entry of yield* config.entries())
        if (entry.type === "document") policy = { ...policy, ...entry.info.compaction?.action_memory }
      return policy
    })
    const prepare = Effect.fnUntraced(function* (id: SessionSchema.ID, messages: Messages, policy: Policy) {
      const saved = yield* db
        .select()
        .from(SessionFoldTable)
        .where(eq(SessionFoldTable.session_id, id))
        .all()
        .pipe(Effect.orDie)
      return plan(messages, saved, policy)
    })
    return Service.of({
      prepareDraft: Effect.fnUntraced(function* (load) {
        if (!flags.current().action_memory.enabled) return
        const policy = yield* settings()
        if (!policy.precompute) return
        const context = yield* load
        const { messages, session, model } = context
        const at = messages.findLastIndex((m) => m.type === "assistant")
        const anchor = messages[at]
        if (
          anchor?.type !== "assistant" ||
          anchor.error ||
          !anchor.time.completed ||
          anchor.agent !== context.agent.id ||
          anchor.model.providerID !== model.ref.providerID ||
          anchor.model.id !== model.ref.id ||
          anchor.model.variant !== model.ref.variant ||
          !anchor.tokens ||
          anchor.tokens.cache.read + anchor.tokens.cache.write === 0
        )
          return
        const age = (yield* Clock.currentTimeMillis) - DateTime.toEpochMillis(anchor.time.created)
        if (age >= (Provider.cacheLifetimeMs(model.cache?.ttl) ?? 300_000) - (policy.cache_margin_ms ?? 30_000)) return
        const { ranges } = yield* prepare(session.id, messages, policy)
        if (ranges.some(({ fold }) => fold.status === "prepared")) return
        const candidate = ranges.find(({ fold }) => fold.status === "candidate")
        if (!candidate) return
        const { fold, fingerprint } = candidate
        const ids = new Set(fold.sourceIDs)
        const sources = messages
          .slice(0, at)
          .filter((m) => ids.has(m.id))
          .flatMap((m) => action(m, policy) ?? [])
        if (sources.length !== ids.size) return
        const prefix = replace(
          messages.slice(0, at),
          ranges.filter(({ fold }) => fold.status === "applied"),
        )
        if (preparing.has(session.id)) return
        preparing.add(session.id)
        yield* Effect.gen(function* () {
          yield* updated(session.id)
          const text = yield* write({ context, prefix, sources, policy }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("could not prepare action fold", { sessionID: session.id, error }).pipe(
                Effect.as(undefined),
              ),
            ),
          )
          if (!text || !flags.current().action_memory.enabled) return
          const replacement = `[Folded actions — historical record. Originals: recall_action with ${fold.sourceIDs.join(", ")}]\n${text}`
          if (fold.originalTokens - Token.estimate(replacement) < (policy.min_saved_tokens ?? 512)) return
          const data = {
            source_ids: fold.sourceIDs,
            fingerprint,
            replacement,
            original_tokens: fold.originalTokens,
            preparation_key: JSON.stringify(policy),
            time_applied: null,
          }
          // A primary request may already have committed the literal excerpt while the model was working.
          yield* db
            .insert(SessionFoldTable)
            .values({ session_id: session.id, first_id: fold.sourceIDs[0]!, ...data })
            .onConflictDoUpdate({
              target: [SessionFoldTable.session_id, SessionFoldTable.first_id],
              set: data,
              setWhere: isNull(SessionFoldTable.time_applied),
            })
            .run()
            .pipe(Effect.orDie)
        }).pipe(
          Effect.ensuring(Effect.sync(() => preparing.delete(session.id)).pipe(Effect.andThen(updated(session.id)))),
        )
      }),
      project: Effect.fnUntraced(function* (id, messages, mode) {
        if (!flags.current().action_memory.enabled) {
          if (mode === "replay" || !messages.some((message) => message.type === "assistant" && message.tokens))
            return { messages }
          // An older measurement may have included a replacement. Restoring the original must count its tokens.
          const applied = yield* db
            .select({ first: SessionFoldTable.first_id })
            .from(SessionFoldTable)
            .where(and(eq(SessionFoldTable.session_id, id), isNotNull(SessionFoldTable.time_applied)))
            .all()
            .pipe(Effect.orDie)
          const previouslyFolded = new Set(applied.map((row) => row.first))
          return { messages, invalidateMeasurement: messages.some((message) => previouslyFolded.has(message.id)) }
        }
        const { ranges, archived } = yield* prepare(id, messages, yield* settings())
        const used = ranges.filter(({ fold }) => mode === "primary" || fold.status === "applied")
        if (!used.length) {
          const restored = new Set(archived.flatMap((fold) => fold.sourceIDs))
          return { messages, invalidateMeasurement: messages.some((message) => restored.has(message.id)) }
        }
        const now = yield* Clock.currentTimeMillis
        const fresh = used.filter(({ fold }) => fold.status !== "applied")
        if (fresh.length)
          yield* db
            .transaction((tx) =>
              Effect.forEach(
                fresh,
                ({ fold, fingerprint }) => {
                  const data = {
                    source_ids: fold.sourceIDs,
                    fingerprint,
                    replacement: fold.replacement,
                    original_tokens: fold.originalTokens,
                    time_applied: now,
                    preparation_key: null,
                  }
                  return tx
                    .insert(SessionFoldTable)
                    .values({ session_id: id, first_id: fold.sourceIDs[0]!, ...data })
                    .onConflictDoUpdate({ target: [SessionFoldTable.session_id, SessionFoldTable.first_id], set: data })
                    .run()
                },
                { discard: true },
              ),
            )
            .pipe(Effect.orDie)
        if (fresh.length) yield* updated(id)
        // Old provider counts may describe a different prefix (including after toggling Labs). Estimate the actual projection.
        return { messages: replace(messages, used), invalidateMeasurement: true }
      }),
      inspect: Effect.fnUntraced(function* (id, messages) {
        const enabled = flags.current().action_memory.enabled
        const { ranges, archived, protectedFrom } = yield* prepare(id, messages, yield* settings())
        return {
          enabled,
          preparing: preparing.has(id),
          messageCount: messages.length,
          lastMessageID: messages.at(-1)?.id,
          protectedFrom,
          folds: [
            ...archived,
            ...ranges
              .map(({ fold }) => (enabled ? fold : { ...fold, status: "archived" as const }))
              .filter((fold) => enabled || fold.appliedAt !== undefined),
          ],
        }
      }),
    })
  }),
)
export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Config.node,
    Database.node,
    Flag.node,
    Bus.node,
    aiClient,
    Model.node,
    SessionModelRequest.node,
    SessionRunnerModel.node,
  ],
})
