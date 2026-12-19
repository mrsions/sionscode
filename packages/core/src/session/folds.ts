export * as SessionFolds from "./folds.js"

import { ContextUsage } from "@opencode/schema/context-usage"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { and, eq, isNotNull, isNull } from "drizzle-orm"
import { Clock, Context, Effect, Layer } from "effect"
import { Bus } from "../bus.js"
import { Config } from "../config.js"
import { Database } from "../database/database.js"
import { aiClient } from "../effect/app-node-platform.js"
import { Flag } from "../flag.js"
import { Model } from "../model.js"
import { Token } from "../util/token.js"
import { ActionMode } from "./action-mode.js"
import type { SessionCompaction } from "./compaction.js"
import type { SessionContext } from "./context.js"
import { SessionEvent } from "./event.js"
import { FoldDecision } from "./fold-decision.js"
import { FoldPlan } from "./fold-plan.js"
import { FoldDraft } from "./fold-draft.js"
import type { SessionMessage } from "./message.js"
import { SessionModelRequest } from "./model-request.js"
import { SessionRunnerModel } from "./runner/model.js"
import type { SessionSchema } from "./schema.js"
import { SessionFoldTable, SessionTable } from "./sql.js"
import { WarmingState } from "./warming-state.js"

type Messages = readonly SessionMessage.Info[]

export interface Interface {
  /** Prepare at most one range during idle time. Never wait for this on a primary request. */
  readonly prepareDraft: <E>(load: Effect.Effect<SessionContext.Loaded, E>) => Effect.Effect<void, E>
  readonly project: (
    id: SessionSchema.ID,
    messages: Messages,
    mode: "primary" | "replay",
    context?: SessionContext.Loaded,
  ) => Effect.Effect<{
    messages: Messages
    invalidateMeasurement?: boolean
  }>
  readonly inspect: (
    id: SessionSchema.ID,
    messages: Messages,
    target?: FoldDecision.Target,
  ) => Effect.Effect<ContextUsage.Info>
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
    const warming = yield* WarmingState.Service
    const preparing = new Set<SessionSchema.ID>()
    const updated = (sessionID: SessionSchema.ID) =>
      bus.publish(SessionEvent.FoldsUpdated, { sessionID }).pipe(Effect.asVoid)
    const settings = Effect.fnUntraced(function* (mode: ActionMode.Mode) {
      let policy: FoldPlan.Policy = {}
      let buffer: SessionCompaction.Settings["buffer"]
      for (const entry of yield* config.entries()) {
        if (entry.type !== "document" || !entry.info.compaction) continue
        policy = { ...policy, ...entry.info.compaction.action_memory }
        buffer = entry.info.compaction.buffer ?? buffer
      }
      if (mode === "task") policy = { ...policy, todo_memory: true }
      return { policy, buffer }
    })
    // Staging a revert keeps the tail in storage until commit. Never let a
    // hidden plan update close a task, even when context predates staging.
    const visible = Effect.fnUntraced(function* (id: SessionSchema.ID, messages: Messages) {
      const session = yield* db
        .select({ revert: SessionTable.revert })
        .from(SessionTable)
        .where(eq(SessionTable.id, id))
        .get()
        .pipe(Effect.orDie)
      const boundary = session?.revert?.messageID
      if (!boundary) return messages
      const at = messages.findIndex((message) => message.id === boundary)
      // A compacted view can start after the boundary. No prefix is known safe.
      return messages.slice(0, Math.max(0, at))
    })
    const saved = (id: SessionSchema.ID) =>
      db.select().from(SessionFoldTable).where(eq(SessionFoldTable.session_id, id)).all().pipe(Effect.orDie)
    const evaluate = Effect.fnUntraced(function* (
      id: SessionSchema.ID,
      history: Messages,
      mode: ActionMode.Mode,
      target?: FoldDecision.Target,
      context?: SessionContext.Loaded,
      replay = false,
    ) {
      const settingsNow = yield* settings(mode)
      const messages = yield* visible(id, history)
      const plan = FoldPlan.plan(messages, yield* saved(id), settingsNow.policy)
      const now = yield* Clock.currentTimeMillis
      const decision = replay
        ? undefined
        : FoldDecision.decide({
            ...settingsNow,
            messages,
            ranges: plan.ranges,
            now,
            warming: warming.get(id),
            preparing: preparing.has(id),
            target,
            context: context && messages !== history ? { ...context, messages, invalidateMeasurement: true } : context,
          })
      return { ...plan, messages, decision, now }
    })
    return Service.of({
      prepareDraft: Effect.fnUntraced(function* (load) {
        const mode = yield* ActionMode.read(flags)
        if (mode === "off") return
        const { policy } = yield* settings(mode)
        if (!policy.precompute) return
        const context = yield* load
        const { session, model } = context
        const messages = yield* visible(session.id, context.messages)
        const cache = FoldDecision.window(messages, { model, agent: context.agent.id }, warming.get(session.id))
        if (!cache || cache.until - (yield* Clock.currentTimeMillis) <= (policy.cache_margin_ms ?? 30_000)) return
        const at = cache.at
        const stored = yield* saved(session.id)
        const { ranges } = FoldPlan.plan(messages, stored, policy)
        const candidate = ranges.find(({ fold }) => fold.status === "candidate")
        if (!candidate) return
        const { fold, fingerprint, task } = candidate
        const [first] = fold.sourceIDs
        if (!first) return
        const previous = stored.find((row) => row.first_id === first)
        const ids = new Set(fold.sourceIDs)
        const sources = messages
          .slice(0, at)
          .filter((m) => ids.has(m.id))
          .flatMap((m) => FoldPlan.action(m, policy, task) ?? [])
        if (sources.length !== ids.size) return
        const prefix = FoldPlan.replace(
          messages.slice(0, at),
          ranges.filter(({ fold }) => fold.status === "applied"),
        )
        if (preparing.has(session.id)) return
        preparing.add(session.id)
        yield* Effect.gen(function* () {
          yield* updated(session.id)
          const text = yield* write({ context, prefix, sources, goal: fold.goal, task, policy }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("could not prepare action fold", { sessionID: session.id, error }).pipe(
                Effect.as(undefined),
              ),
            ),
          )
          if (!text || (yield* ActionMode.read(flags)) !== mode) return
          const outcomes = sources.flatMap((source) => source.outcomes)
          const replacement = [
            FoldPlan.heading(fold, task),
            text,
            ...(outcomes.length ? ["Recorded outcomes:", ...outcomes] : []),
          ].join("\n")
          if (fold.originalTokens - Token.estimate(replacement) < (policy.min_saved_tokens ?? 512)) return
          const data = {
            source_ids: fold.sourceIDs,
            fingerprint,
            replacement,
            original_tokens: fold.originalTokens,
            preparation_key: JSON.stringify(policy),
            time_applied: null,
          }
          // A candidate's first source was not claimed by a valid application.
          // Replace only the stale application we saw, never one committed during generation.
          yield* db
            .insert(SessionFoldTable)
            .values({ session_id: session.id, first_id: first, ...data })
            .onConflictDoUpdate({
              target: [SessionFoldTable.session_id, SessionFoldTable.first_id],
              set: data,
              setWhere:
                previous && previous.time_applied !== null
                  ? and(
                      eq(SessionFoldTable.fingerprint, previous.fingerprint),
                      eq(SessionFoldTable.time_applied, previous.time_applied),
                    )
                  : isNull(SessionFoldTable.time_applied),
            })
            .run()
            .pipe(Effect.orDie)
        }).pipe(
          Effect.ensuring(Effect.sync(() => preparing.delete(session.id)).pipe(Effect.andThen(updated(session.id)))),
        )
      }),
      project: Effect.fnUntraced(function* (id, messages, mode, context) {
        const memory = yield* ActionMode.read(flags)
        if (memory === "off") {
          const prefix = yield* visible(id, messages)
          if (prefix !== messages) return { messages: prefix, invalidateMeasurement: true }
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
        const target = context && { model: context.model, agent: context.agent.id }
        const {
          messages: prefix,
          ranges,
          restored,
          decision,
          now,
        } = yield* evaluate(id, messages, memory, target, context, mode === "replay")
        const used = ranges.filter(({ fold }) => decision?.apply || fold.status === "applied")
        if (!used.length) return { messages: prefix, invalidateMeasurement: restored || prefix !== messages }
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
        return { messages: FoldPlan.replace(prefix, used), invalidateMeasurement: true }
      }),
      inspect: Effect.fnUntraced(function* (id, history, target) {
        const mode = yield* ActionMode.read(flags)
        const enabled = mode !== "off"
        const { messages, ranges, archived, protectedFrom, decision } = yield* evaluate(
          id,
          history,
          mode,
          target,
          undefined,
          !enabled,
        )
        const lastMessageID = messages.at(-1)?.id
        return {
          enabled,
          ...(decision ? { decision } : {}),
          preparing: preparing.has(id),
          messageCount: messages.length,
          ...(lastMessageID ? { lastMessageID } : {}),
          ...(protectedFrom ? { protectedFrom } : {}),
          folds: [
            // Archives can reference sources outside the visible prefix, including the reverted tail.
            ...(messages === history ? archived : []),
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
    WarmingState.node,
    Bus.node,
    aiClient,
    Model.node,
    SessionModelRequest.node,
    SessionRunnerModel.node,
  ],
})
