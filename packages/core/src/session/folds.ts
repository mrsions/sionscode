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
import { FoldTree } from "./fold-tree.js"
import { FoldPolicy } from "./fold-policy.js"
import { SessionHistory } from "./history.js"
import type { SessionContext } from "./context.js"
import { SessionEvent } from "./event.js"
import { FoldDecision } from "./fold-decision.js"
import { FoldPlan } from "./fold-plan.js"
import { FoldDraft } from "./fold-draft.js"
import { Hcm } from "./hcm.js"
import type { SessionMessage } from "./message.js"
import { SessionModelRequest } from "./model-request.js"
import { SessionRunnerModel } from "./runner/model.js"
import type { SessionSchema } from "./schema.js"
import { SessionFoldNodeTable, SessionFoldTable, SessionTable } from "./sql.js"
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
    hcm?: Hcm.Source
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
    const settings = (mode: ActionMode.Mode) => FoldPolicy.read(config, flags, mode)
    const tree = Effect.fnUntraced(function* (
      id: SessionSchema.ID,
      messages: Messages,
      plan: ReturnType<typeof FoldPlan.plan>,
      policy: FoldPolicy.Settings,
    ) {
      if (policy.depth < 2) return []
      return FoldTree.build(id, messages, plan, policy, yield* FoldTree.load(db, id))
    })
    const prepareParent = Effect.fnUntraced(function* (
      context: SessionContext.Loaded,
      parent: FoldTree.Parent,
      policy: FoldPlan.Policy,
    ) {
      const id = context.session.id
      if (preparing.has(id)) return
      preparing.add(id)
      yield* Effect.gen(function* () {
        yield* updated(id)
        const draft = yield* write({
          context,
          policy,
          prefix: [],
          sources: [],
          children: parent.children.map((child) => ({ id: child.id, summary: child.fold.replacement })),
        }).pipe(Effect.catch(() => Effect.undefined))
        if (!draft) return
        const text = FoldTree.summarize(parent, draft.text)
        if (!text) return
        const current = yield* FoldPolicy.read(config, flags)
        if (current.depth < parent.level) return
        // The model call is outside the transaction. Re-read the durable history,
        // including newer plan snapshots, rather than trusting the idle context.
        yield* db
          .transaction(() =>
            Effect.gen(function* () {
              const history = yield* SessionHistory.load(db, id, context.model.ref)
              const messages = Hcm.transport(id, yield* visible(id, history), current.policy)
              const plan = FoldPlan.plan(messages, yield* saved(id), current.policy)
              const live = (yield* tree(id, messages, plan, current)).find(
                (node) => node.fingerprint === parent.fingerprint,
              )
              if (live?.fold.hold !== "draft") return
              const data = FoldTree.record(id, live, null, text, draft.cost)
              yield* db
                .insert(SessionFoldNodeTable)
                .values(data)
                .onConflictDoUpdate({
                  target: [SessionFoldNodeTable.session_id, SessionFoldNodeTable.node_id],
                  set: data,
                })
                .run()
            }),
          )
          .pipe(Effect.catch((error) => Effect.logWarning("Could not save action memory draft", { id, error })))
      }).pipe(Effect.ensuring(Effect.sync(() => preparing.delete(id)).pipe(Effect.andThen(updated(id)))))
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
      return FoldPlan.visible(messages, session?.revert?.messageID)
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
      const original = yield* visible(id, history)
      const messages = Hcm.transport(id, original, settingsNow.policy)
      const plan = FoldPlan.plan(messages, yield* saved(id), settingsNow.policy)
      const parents = yield* tree(id, messages, plan, settingsNow)
      const { index } = plan
      const now = yield* Clock.currentTimeMillis
      // Rebuild the last committed cut from the validated versions. Only a primary
      // request can switch cuts. Never append evidence to the durable original.
      const annotated = Hcm.references(messages, settingsNow.policy, original, id)
      const cut = (apply: boolean) => {
        const roots = FoldTree.roots(plan.ranges, parents, apply)
        return { roots, sent: roots.length ? FoldPlan.replace(annotated, roots) : annotated }
      }
      const current = cut(false)
      const candidate = replay ? current : cut(true)
      const epoch = settingsNow.policy.hcm ? { current: current.sent, candidate: candidate.sent } : undefined
      const decision = replay
        ? undefined
        : FoldDecision.decide({
            ...settingsNow,
            messages,
            ranges: parents.length
              ? [...plan.ranges, ...parents].sort(
                  (a, b) => (index.get(a.fold.sourceIDs[0]!) ?? 0) - (index.get(b.fold.sourceIDs[0]!) ?? 0),
                )
              : plan.ranges,
            now,
            warming: warming.get(id),
            preparing: preparing.has(id),
            target,
            epoch,
            context:
              context && (epoch || messages !== history)
                ? { ...context, messages: current.sent, invalidateMeasurement: true }
                : context,
          })
      return {
        ...plan,
        parents,
        messages,
        original,
        policy: settingsNow.policy,
        decision,
        now,
        inactive: settingsNow.inactive,
        ...(decision?.apply ? candidate : current),
      }
    })
    return Service.of({
      prepareDraft: Effect.fnUntraced(function* (load) {
        const mode = yield* ActionMode.read(flags)
        if (mode === "off") return
        const current = yield* settings(mode)
        const { policy } = current
        if (!policy.precompute) return
        const context = yield* load
        const { session, model } = context
        const messages = Hcm.transport(session.id, yield* visible(session.id, context.messages), policy)
        const cache = FoldDecision.window(messages, { model, agent: context.agent.id }, warming.get(session.id))
        if (!cache || cache.until - (yield* Clock.currentTimeMillis) <= (policy.cache_margin_ms ?? 30_000)) return
        const at = cache.at
        const stored = yield* saved(session.id)
        const plan = FoldPlan.plan(messages, stored, policy)
        const { ranges } = plan
        const candidate = ranges.find(({ fold }) => fold.status === "candidate")
        const parents = yield* tree(session.id, messages, plan, current)
        const parent = parents.find((node) => node.fold.hold === "draft")
        if (parent) return yield* prepareParent(context, parent, current.level(parent.level))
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
        const prefix = FoldPlan.replace(messages.slice(0, at), FoldTree.roots(ranges, parents, false))
        if (preparing.has(session.id)) return
        preparing.add(session.id)
        yield* Effect.gen(function* () {
          yield* updated(session.id)
          const draft = yield* write({ context, prefix, sources, goal: fold.goal, task, policy }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("could not prepare action fold", { sessionID: session.id, error }).pipe(
                Effect.as(undefined),
              ),
            ),
          )
          if (!draft || (yield* ActionMode.read(flags)) !== mode) return
          if (JSON.stringify((yield* settings(mode)).policy) !== JSON.stringify(policy)) return
          const outcomes = sources.flatMap((source) => source.outcomes)
          const replacement = [
            FoldPlan.heading(fold, task),
            draft.text,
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
          roots: used,
          sent,
          original,
          policy,
          ranges,
          parents,
          restored,
          decision,
          now,
        } = yield* evaluate(id, messages, memory, target, context, mode === "replay")
        const apply = decision?.apply === true
        const source = policy.hcm ? { hcm: { messages: original, roots: used } } : {}
        if (!used.length) {
          return { ...source, messages: sent, invalidateMeasurement: restored || sent !== messages }
        }
        const fresh = apply ? ranges.filter(({ fold }) => fold.status !== "applied") : []
        const promoted = apply ? parents.filter(({ fold }) => !fold.hold && fold.status !== "applied") : []
        if (fresh.length || promoted.length) {
          yield* db
            .transaction((tx) =>
              Effect.gen(function* () {
                for (const parent of promoted) {
                  const row = FoldTree.record(id, parent, now)
                  yield* tx
                    .insert(SessionFoldNodeTable)
                    .values(row)
                    .onConflictDoUpdate({
                      target: [SessionFoldNodeTable.session_id, SessionFoldNodeTable.node_id],
                      set: row,
                    })
                    .run()
                }
                for (const { fold, fingerprint } of fresh) {
                  const first = fold.sourceIDs[0]
                  if (!first) continue
                  const data = {
                    source_ids: fold.sourceIDs,
                    fingerprint,
                    replacement: fold.replacement,
                    original_tokens: fold.originalTokens,
                    time_applied: now,
                    preparation_key: null,
                  }
                  yield* tx
                    .insert(SessionFoldTable)
                    .values({ session_id: id, first_id: first, ...data })
                    .onConflictDoUpdate({ target: [SessionFoldTable.session_id, SessionFoldTable.first_id], set: data })
                    .run()
                }
              }),
            )
            .pipe(Effect.orDie)
          yield* updated(id)
        }
        // Old provider counts may describe a different prefix (including after toggling Labs). Estimate the actual projection.
        return { ...source, messages: sent, invalidateMeasurement: true }
      }),
      inspect: Effect.fnUntraced(function* (id, history, target) {
        const mode = yield* ActionMode.read(flags)
        const enabled = mode !== "off"
        const { messages, original, policy, ranges, parents, archived, protectedFrom, decision, inactive } =
          yield* evaluate(id, history, mode, target, undefined, !enabled)
        const lastMessageID = messages.at(-1)?.id
        const handoff = policy.hcm && Hcm.prior(original, id)
        return {
          enabled,
          ...(handoff && {
            handoff: {
              checkpoint: original[0]!.id,
              previous: handoff.previous,
              roots: handoff.roots.length,
              requests: handoff.requests.length,
              corrections: handoff.corrections.length,
              open: policy.todo_memory ? handoff.todos.length : 0,
              unresolved: [
                ...new Set(handoff.checks.filter((item) => item.state !== "passed").map((item) => item.source)),
              ],
            },
          }),
          ...(inactive ? { hierarchyInactive: true } : {}),
          ...(decision ? { decision } : {}),
          preparing: preparing.has(id),
          messageCount: messages.length,
          ...(lastMessageID ? { lastMessageID } : {}),
          ...(protectedFrom ? { protectedFrom } : {}),
          folds: [
            // Archives can reference sources outside the visible prefix, including the reverted tail.
            ...(original === history ? archived : []),
            ...[...ranges, ...parents]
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
