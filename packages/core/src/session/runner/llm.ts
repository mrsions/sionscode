export * as SessionRunnerLLM from "./llm.js"

import { Message } from "@opencode/ai/effect"
import { and, desc, eq, inArray, sql } from "drizzle-orm"
import { Cause, Clock, Effect, Exit, FiberMap, Layer, Stream } from "effect"
import { Database } from "../../database/database.js"
import { Bus } from "../../bus.js"
import { CodeModeAgents } from "../../codemode/agents.js"
import { ServerHandoff } from "../../codemode/handoff-signal.js"
import { Environment } from "../../environment/index.js"
import { Flag } from "../../flag.js"
import { LocationLifecycle } from "../../location-lifecycle.js"
import { Environments } from "../../environments.js"
import { SessionCwd } from "../cwd.js"
import { InstructionState } from "../instruction-state.js"
import { SessionCompaction } from "../compaction.js"
import { CodeModeRepl } from "../../codemode/repl.js"
import { SessionContext } from "../context.js"
import { SessionFallback } from "../fallback.js"
import { SessionEvent } from "../event.js"
import { SessionInbox } from "../inbox.js"
import { PersistentReasoning } from "../persistent-reasoning.js"
import { SessionBackground } from "../background.js"
import { Job } from "../../job.js"
import { SessionHistory } from "../history.js"
import { Hcm } from "../hcm.js"
import { SessionFolds } from "../folds.js"
import { SessionModelRequest } from "../model-request.js"
import { SessionModelTransport } from "../model-transport.js"
import { SessionMessage } from "../message.js"
import { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"
import { SessionMessageTable } from "../sql.js"
import { SessionTitle } from "../title.js"
import { MediaLimit } from "../media-limit.js"
import { ThinkingSignature } from "../thinking-signature.js"
import { toSessionError } from "../to-session-error.js"
import { DrainResult, reach, Service, type Interface, type Position } from "./index.js"
import { Snapshot } from "../../snapshot.js"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { aiClient } from "../../effect/app-node-platform.js"
import { StepFailedError } from "../error.js"
import { SessionRunnerRetry } from "./retry.js"
import { SessionStep } from "./step.js"
import { PersistentPty } from "../../persistent-pty/index.js"
import { ToolOutput } from "../../tool-output.js"
import { Plugin } from "../../plugin.js"
import { PluginHooks } from "../../plugin/hooks.js"
import { MAX_STEPS_PROMPT } from "./max-steps.js"

const MAX_MEDIA_RECOVERIES = 4

const CONTINUE_AFTER_OUTPUT_LIMIT =
  "Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces."

type DrainInput = Parameters<Interface["drain"]>[0]

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const flags = yield* Flag.Service
    const lifecycle = yield* LocationLifecycle.Service
    const store = yield* SessionStore.Service
    const context = yield* SessionContext.Service
    const modelTransport = yield* SessionModelTransport.Service
    const db = (yield* Database.Service).db
    const inbox = yield* SessionInbox.Service
    const compaction = yield* SessionCompaction.Service
    const folds = yield* SessionFolds.Service
    const plugins = yield* Plugin.Service
    const hooks = yield* PluginHooks.Service
    const jobs = yield* Job.Service
    const title = yield* SessionTitle.Service
    const openFallback = yield* SessionFallback.Service
    const steps = yield* SessionStep.make
    const cwd = yield* SessionCwd.make
    const pty = yield* PersistentPty.Service
    const handoff = yield* ServerHandoff.Service
    const repl = yield* CodeModeRepl.Service
    const mediaLimits = yield* MediaLimit.Service
    const signatures = yield* ThinkingSignature.Service
    // Title generation starts once input is visible and must not delay model execution.
    const titles = yield* FiberMap.make<SessionSchema.ID, void, never>()
    const foldDrafts = yield* FiberMap.make<SessionSchema.ID, void, never>()

    // Retain only the model reference, never a sleeping closure over a large history.
    // The bus is process-wide; arm only sessions completed by this Location's runner.
    const pendingFolds = new Map<SessionSchema.ID, SessionContext.Loaded["model"]["ref"]>()
    const idleFolds = yield* FiberMap.make<SessionSchema.ID, void, never>()
    yield* bus
      .subscribe([
        SessionEvent.Execution.Succeeded,
        SessionEvent.Execution.Failed,
        SessionEvent.Execution.Interrupted,
        SessionEvent.Execution.Started,
        SessionEvent.InboxEnqueued,
        SessionEvent.Deleted,
      ])
      .pipe(
        Stream.runForEach((event) => {
          const id = event.data.sessionID
          const ref = pendingFolds.get(id)
          pendingFolds.delete(id)
          if (event.type !== SessionEvent.Execution.Succeeded.type || !ref) return FiberMap.remove(idleFolds, id)
          return FiberMap.run(
            idleFolds,
            id,
            folds
              .prepareIdle(
                id,
                SessionMessage.ID.fromEvent(event.id),
                ref,
                context.select(id).pipe(Effect.flatMap(context.load)),
              )
              .pipe(
                Effect.catchCause((cause) => Effect.logDebug("idle action folds stopped", { sessionID: id, cause })),
              ),
          ).pipe(Effect.asVoid)
        }),
        Effect.forkScoped({ startImmediately: true }),
      )
    // Completes an assistant whose step never published a terminal, so its row cannot stay open.
    const settleAssistant = (sessionID: SessionSchema.ID, assistantMessageID: SessionMessage.ID) =>
      bus.publish(SessionEvent.Step.Failed, {
        sessionID,
        assistantMessageID,
        error: { type: "aborted", message: "Step interrupted" },
      })

    // Each drain is one turn and starts its own trace, whatever fiber woke it.
    const drain = Effect.fn("SessionRunner.drain", { root: true })(function* (input: DrainInput) {
      const sessionID = input.sessionID
      const promotable = input.promotable ?? "input"
      let at: Position = input.at ?? { _tag: "Fresh", forced: false }
      // The step allowance. `at` carries it for a handoff: a mid-turn reset to step 1 always runs
      // that step, which records the next position, before the next handoff can happen.
      let step = at._tag === "Continue" ? at.step : 1
      let entering = true
      if (at._tag === "Fresh" && !at.forced) {
        const pending = yield* SessionInbox.boundary(db, sessionID, reach(at, entering, promotable))
        if (pending._tag === "Empty" || pending._tag === "Parked") return DrainResult.Complete()
      }
      yield* plugins.awaitActivation
      yield* settleStaleCompactions(sessionID)
      yield* settleStaleToolCalls(sessionID)

      const advanceToStep = Effect.fn("SessionRunner.advanceToStep")(() =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            while (true) {
              if (lifecycle.isClosed()) {
                yield* restore(modelTransport.close(sessionID))
                return DrainResult.Reloaded({ at })
              }
              // Location entry and idle boundaries allow queued controls, not necessarily queued prompts.
              const pending = yield* inbox.serialized(
                sessionID,
                Effect.gen(function* () {
                  const next = yield* SessionInbox.boundary(db, sessionID, reach(at, entering, promotable))
                  if (next._tag !== "Control") return next
                  const item = next.item
                  if (item.type === "compaction")
                    yield* bus.publishAll([
                      [SessionEvent.InboxDelivered, { sessionID, inboxID: item.id }],
                      [SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID: item.id }],
                    ])
                  if (item.type === "move")
                    yield* restore(
                      Effect.gen(function* () {
                        yield* modelTransport.close(sessionID)
                        yield* bus.publishAll([
                          [SessionEvent.InboxDelivered, { sessionID, inboxID: item.id }],
                          [SessionEvent.Moved, { sessionID, ...item.payload }],
                        ])
                      }),
                    )
                  return next
                }),
              )
              // Anything but a steer outside a turn starts a fresh one, with a fresh step allowance.
              const steered =
                pending._tag === "Control"
                  ? pending.item.delivery === "steer"
                  : pending._tag === "Promote" && pending.items[0].delivery === "steer"
              if (at._tag !== "Continue" && !steered) {
                entering = true
                step = 1
              }
              // The destination drain picks up unforced: the move itself was this boundary's work.
              if (pending._tag === "Control" && pending.item.type === "move")
                return DrainResult.Moved({ at: at._tag === "Fresh" ? { _tag: "Fresh", forced: false } : at })
              if (pending._tag === "Control") {
                const inputID = pending.item.id
                const focus = pending.item.type === "compaction" ? pending.item.focus : undefined
                const compacted = yield* restore(
                  Effect.gen(function* () {
                    yield* plugins.awaitActivation
                    const selected = yield* context.select(sessionID)
                    const result = yield* compaction.compact({
                      reason: "manual",
                      focus,
                      inputID,
                      context: yield* previewCompaction(selected),
                    })
                    if (result.status === "completed") mediaLimits.clearSession(sessionID)
                    return result
                  }).pipe(
                    Effect.catch((error) =>
                      bus.publish(SessionEvent.Compaction.Failed, {
                        sessionID,
                        reason: "manual",
                        inputID,
                        error: toSessionError(error),
                      }),
                    ),
                  ),
                ).pipe(Effect.exit)
                if (Exit.isFailure(compacted)) {
                  yield* bus.publish(SessionEvent.Compaction.Failed, {
                    sessionID,
                    reason: "manual",
                    error: Cause.hasInterruptsOnly(compacted.cause)
                      ? { type: "aborted", message: "Compaction cancelled" }
                      : { type: "compaction.failed", message: Cause.pretty(compacted.cause) },
                    inputID,
                  })
                  return yield* Effect.failCause(compacted.cause)
                }
                if (at._tag === "Fresh") at = { _tag: "Fresh", forced: false }
                continue
              }
              if ((at._tag === "BetweenTurns" || (at._tag === "Fresh" && !at.forced)) && pending._tag !== "Promote") {
                // Control-only drains such as a manual compaction never ran the model, so they skip the hook.
                if (pending._tag === "Parked" || at._tag !== "BetweenTurns") return DrainResult.Complete()
                // The Session would go idle; a plugin may admit input to keep this execution working.
                yield* restore(
                  SessionBackground.outstanding(jobs, store, sessionID).pipe(
                    Effect.flatMap((background) =>
                      hooks.trigger("session", "experimental.idle", { sessionID, background }),
                    ),
                  ),
                )
                if (!(yield* SessionInbox.has(db, sessionID, "input"))) return DrainResult.Complete()
                continue
              }
              const ready = yield* restore(
                Effect.gen(function* () {
                  const selected = yield* prepareContext(sessionID)
                  // Leave the new request in the inbox until the old transcript has its own checkpoint.
                  // Re-plan after the model call: controls and steers can arrive while it is running.
                  if ((entering || pending._tag === "Promote") && (yield* compaction.mayTransition(selected))) {
                    const preview = yield* previewCompaction(selected)
                    const next = yield* SessionInbox.boundary(db, sessionID, reach(at, entering, promotable))
                    if (next._tag === "Control") return undefined
                    const result = yield* compaction.compact({ reason: "hcm-transition", context: preview })
                    if (result.status === "failed") return yield* new StepFailedError({ error: result.error })
                    if (result.status === "completed") {
                      mediaLimits.clearSession(sessionID)
                      return undefined
                    }
                  }
                  // Delivery re-plans after preparation; only a fresh turn's entry may take a queued prompt.
                  const promoted = yield* inbox.promote(
                    sessionID,
                    entering && at._tag !== "Continue" ? promotable : "steer",
                  )
                  // A control admitted during context preparation owns this boundary.
                  if (promoted === undefined) return undefined
                  if (promoted > 0 && !selected.session.parentID && SessionTitle.isUntitled(selected.session))
                    yield* FiberMap.run(titles, sessionID, title.generate(sessionID), {
                      onlyIfMissing: true,
                    })
                  if (promoted > 0) step = 1
                  const turn = (yield* flags.enabled("model_fallback")) ? yield* openFallback(selected) : undefined
                  return { _tag: "Ready" as const, context: turn ? yield* loadRouted(sessionID, turn) : yield* loadContext(selected), turn }
                }),
              )
              if (ready) return ready
            }
          }),
        ),
      )

      while (true) {
        const next = yield* advanceToStep()
        if (next._tag !== "Ready") return next
        const continuing = yield* runStep(next.context, step, input.interruption, input.stopReason, next.turn)
        step++
        at = continuing ? { _tag: "Continue", step } : { _tag: "BetweenTurns" }
        entering = false
      }
    })

    // Only settled history; preview instruction updates without admitting them after a manual marker.
    const previewCompaction = Effect.fn("SessionRunner.previewCompaction")(function* (selected: SessionContext.Selection) {
      const { session, agent, tools, instructions } = selected
      const model = yield* context.resolveModel(session, { kind: "compaction", agent: agent.id })
      const history = yield* SessionHistory.preview(db, session.id, instructions, model.ref)
      const projection =
        (yield* flags.enabled("hcm_v2")) && (yield* flags.enabled("action_memory"))
          ? yield* folds.project(session.id, history.messages, "replay")
          : { messages: history.messages }
      return { session, agent, tools, model, initial: history.initial, ...projection }
    })

    const prepareContext = Effect.fn("SessionRunner.prepareContext")(function* (sessionID: SessionSchema.ID) {
      // Plugins can reload mid-turn; each step and retry must read the settled agents, models and skills.
      yield* plugins.awaitActivation
      const selected = yield* context.select(sessionID)
      // A blocked initial instruction baseline must leave admitted input pending.
      yield* InstructionState.prepare(db, bus, selected.instructions, sessionID)
      return selected
    })

    const loadContext = Effect.fn("SessionRunner.loadContext")(function* (selected: SessionContext.Selection) {
      const loaded = yield* context.load(selected)
      if (selected.replModeKey !== undefined && CodeModeRepl.needsEmptyNotice(loaded.messages)) {
        if (yield* repl.isEmpty(db, selected.session.id, selected.replModeKey)) {
          yield* bus.publish(SessionEvent.Synthetic, {
            sessionID: selected.session.id,
            text: CodeModeRepl.EMPTY_NOTICE,
            description: "Code Mode REPL reset",
            metadata: { notice: CodeModeRepl.NOTICE_KIND },
          })
          return yield* context.load(selected)
        }
      }
      return loaded
    })

    const loadRouted = Effect.fn("SessionRunner.loadRouted")(function* (sessionID: SessionSchema.ID, turn: SessionFallback.Turn) {
      while (true) {
        yield* plugins.awaitActivation
        const selection = yield* context.select(sessionID, turn.route())
        yield* InstructionState.prepare(db, bus, selection.instructions, sessionID)
        const result = yield* loadContext(selection).pipe(Effect.result)
        if (result._tag === "Success") return result.success
        const error = toSessionError(result.failure)
        if (error.type !== "provider.no-route" && error.type !== "provider.auth") return yield* Effect.fail(result.failure)
        if (!(yield* turn.advance("unavailable", error))) return yield* Effect.fail(result.failure)
      }
    })

    /** Owns logical Step policy; each attempt owns its streaming, tools, and durable settlement. */
    const runStep = Effect.fn("SessionRunner.runStep")(function* (
      first: SessionContext.Loaded,
      step: number,
      interruption: DrainInput["interruption"],
      stopReason: DrainInput["stopReason"],
      turn?: SessionFallback.Turn,
    ) {
      const sessionID = first.session.id
      let assistantMessageID = SessionMessage.ID.create()
      let retry = yield* SessionRunnerRetry.make(bus, sessionID)
      let initial: SessionContext.Loaded | undefined = first
      let recoverOverflow = true
      let mediaRecoveries = MAX_MEDIA_RECOVERIES
      let recoverSignature = true
      let recoverContinuation = true
      let retryAttempt: number | undefined
      while (true) {
        // Reuse boundary preparation once; retries refresh context without delivering more input.
        const raw =
          initial ??
          (turn ? yield* loadRouted(sessionID, turn) : yield* prepareContext(sessionID).pipe(
            Effect.flatMap(retryAttempt === undefined ? loadContext : context.load),
          ))
        initial = undefined
        const persistent = PersistentReasoning.selected(raw.model.ref)
        if (
          raw.agent.id === PersistentReasoning.agentID &&
          !persistent &&
          (yield* flags.enabled("persistent_reasoning"))
        )
          return yield* new StepFailedError({
            error: { type: "persistent_model_unsupported", message: PersistentReasoning.unsupported },
          })
        const deadline =
          persistent && (yield* flags.enabled("persistent_reasoning"))
            ? yield* PersistentReasoning.deadline(db, sessionID)
            : undefined
        if (deadline !== undefined && (yield* Clock.currentTimeMillis) >= deadline)
          return yield* new StepFailedError({
            error: {
              type: "reasoning_deadline_exceeded",
              message:
                "The persistent reasoning deadline expired. Send a new message to continue. / 지속 추론 시간이 만료됐습니다. 계속하려면 새 메시지를 보내세요.",
            },
          })
        const projection = yield* folds.project(sessionID, raw.messages, "primary", raw)
        const loaded = { ...raw, ...projection }
        const estimate = SessionCompaction.estimatePrompt(loaded)
        const compacted = yield* compaction.compact({ reason: "auto", context: loaded, estimate })
        if (compacted.status === "failed") {
          const why = SessionFallback.reason(compacted.error, false)
          if (turn && !compacted.separateModel && why && (yield* turn.advance(why, compacted.error))) {
            retryAttempt = undefined
            retry = yield* SessionRunnerRetry.make(bus, sessionID)
            assistantMessageID = SessionMessage.ID.create()
            continue
          }
          return yield* new StepFailedError({ error: compacted.error })
        }
        if (compacted.status === "completed") {
          mediaLimits.clearSession(sessionID)
          assistantMessageID = SessionMessage.ID.create()
          continue
        }
        yield* compaction.precompute(Effect.succeed(loaded), estimate)
        const stepLimitReached = loaded.agent.info.steps !== undefined && step >= loaded.agent.info.steps
        const transcript = SessionModelRequest.baseTranscript({
          agent: loaded.agent.info,
          model: loaded.model,
          tools: loaded.tools,
          initial: loaded.initial,
          messages: loaded.messages,
          attachmentPaths: loaded.attachmentPaths,
        })
        if (deadline !== undefined) PersistentReasoning.prepare(transcript, loaded.messages, deadline)
        const protectedParts =
          loaded.hcm && (yield* hooks.has("session", "context", loaded.model.ref.providerID))
            ? Hcm.evidence(transcript.messages)
            : undefined
        const prepared = yield* context.request
          .primary({
            session: loaded.session,
            agent: loaded.agent.id,
            model: loaded.model,
            tools: loaded.tools,
            system: transcript.system,
            messages: stepLimitReached
              ? [...transcript.messages, Message.assistant(MAX_STEPS_PROMPT)]
              : transcript.messages,
            // Keep tool definitions on the final Step to preserve the provider's cached prefix.
            toolChoice: stepLimitReached ? "none" : undefined,
            webSocket: "session",
            inputTokens: estimate,
          })
          .pipe(
            // The hook event holds every message from before images are bounded, screenshots included, and is a separate
            // copy once a plugin hook has rewritten it. The step and its tool callbacks live as long as the slowest tool,
            // so they keep only what they use.
            Effect.map((prepared) => ({
              request: prepared.request,
              options: prepared.options,
              context: prepared.context,
              retry: prepared.retry,
              executeTool: prepared.executeTool,
            })),
          )
        if (protectedParts && !Hcm.preserved(protectedParts, prepared.request.messages)) {
          return yield* new StepFailedError({
            error: {
              type: "hcm.evidence-missing",
              message:
                "A context hook changed protected evidence. Check the context plugin settings. / 컨텍스트 훅이 보호된 근거를 바꿨습니다. 컨텍스트 플러그인 설정을 확인하세요.",
            },
          })
        }
        const activeCwd = yield* cwd.current(sessionID)
        const endsTurnTool =
          (yield* flags.enabled("codemode_agents")) &&
          CodeModeAgents.sessionMarker(loaded.session.id, loaded.session.metadata)?.structured === true
            ? CodeModeAgents.OUTPUT_TOOL
            : undefined
        const outcome = yield* steps
          .attempt({
            retainOutput: (yield* flags.enabled("hcm_v2")) && (yield* flags.enabled("action_memory")),
            isLocationClosed: lifecycle.isClosed,
            interruption,
            stopReason,
            // Flag off sees exactly the daemon ticket, as on dev.
            handoffPrepared: () => pty.handoffPrepared() || (flags.current().full_codemode.enabled && handoff.active()),
            sessionID,
            assistantMessageID,
            agent: loaded.agent.id,
            model: loaded.model,
            requestedModel: turn?.requestedModel,
            prepared: {
              ...prepared,
              // A tool call can arrive during a reload; its permission check reads the session's agent.
              executeTool: (call) => plugins.awaitActivation.pipe(Effect.andThen(prepared.executeTool(call))),
            },
            ...(endsTurnTool === undefined ? {} : { endsTurnTool }),
            retryAttempt,
            retry: (cause, error, proposed) =>
              retry.decide({
                cause,
                error,
                agent: loaded.agent.id,
                model: loaded.model.ref,
                hook: prepared.retry,
                retry: proposed,
              }),
            fallback: turn && ((error, overflow) => {
              const why = SessionFallback.reason(error, overflow)
              return why ? turn.advance(why, error, overflow ? estimate.measured + estimate.estimated : undefined) : Effect.succeed(undefined)
            }),
            recoverContinuation,
            recoverOverflow: Effect.suspend(() =>
              recoverOverflow
                ? compaction
                    .compact({ reason: "overflow", context: loaded, estimate })
                    .pipe(Effect.map((result) => result.status === "completed"))
                : Effect.succeed(false),
            ),
            recoverMedia: (failure, request) =>
              Effect.sync(() => {
                if (mediaRecoveries <= 0) return false
                const media = SessionModelRequest.measureMedia(request.messages)
                if (failure.details.kind === "media-limit") {
                  const detail = [failure.message, failure.reason.body]
                    .filter((v): v is string => Boolean(v))
                    .join("\n")
                  return mediaLimits.recordCountFailure(sessionID, loaded.model, detail, media.counts)
                }
                return mediaLimits.recordPayloadFailure(sessionID, loaded.model, media.bytes)
              }),
            recoverSignature: Effect.sync(() => {
              if (!recoverSignature) return false
              signatures.reject(loaded.model)
              return true
            }),
          })
          .pipe(Effect.provideService(Environment.CurrentWorkingDirectory, activeCwd))
        retryAttempt = undefined
        const completed = yield* SessionStep.Outcome.$match(outcome, {
          Completed: Effect.fnUntraced(function* (outcome) {
            // The Session is about to go idle, which leaves the background summary time to finish.
            if (!outcome.needsContinuation) {
              yield* compaction.precompute(
                store
                  .context(sessionID)
                  .pipe(
                    Effect.flatMap((messages) =>
                      loaded.hcm
                        ? folds
                            .project(sessionID, messages, "replay")
                            .pipe(Effect.map((projected) => ({ ...raw, ...projected })))
                        : Effect.succeed({ ...loaded, messages }),
                    ),
                  ),
              )
              const memory = flags.current()
              if (memory.action_memory.enabled && memory.hcm_v2.enabled) pendingFolds.set(sessionID, loaded.model.ref)
              else if (memory.action_memory.enabled)
                yield* FiberMap.run(
                  foldDrafts,
                  sessionID,
                  folds
                    .prepareDraft(
                      SessionHistory.load(db, sessionID, loaded.model.ref).pipe(
                        Effect.map((messages) => ({ ...raw, messages })),
                      ),
                    )
                    .pipe(
                      Effect.catchCause((cause) => Effect.logDebug("action fold draft stopped", { sessionID, cause })),
                    ),
                  { onlyIfMissing: true },
                )
            }
            return outcome.needsContinuation
          }),
          Retry: Effect.fnUntraced(function* (outcome) {
            retryAttempt = outcome.decision.attempt
            yield* retry
              .wait({
                decision: outcome.decision,
                error: outcome.error,
                assistantMessageID,
              })
              .pipe(
                Effect.onInterrupt(() =>
                  outcome.freshAssistant || interruption?.() === "shutdown"
                    ? Effect.void
                    : settleAssistant(sessionID, assistantMessageID),
                ),
              )
            if (outcome.freshAssistant) assistantMessageID = SessionMessage.ID.create()
          }),
          OutputLimit: Effect.fn("SessionRunner.continueOutputLimit")(function* (outcome) {
            // The current response is included. User input or any other finish breaks the streak.
            const recent = yield* db
              .select({
                type: SessionMessageTable.type,
                finish: sql<string | null>`json_extract(${SessionMessageTable.data}, '$.finish')`,
              })
              .from(SessionMessageTable)
              .where(
                and(
                  eq(SessionMessageTable.session_id, sessionID),
                  inArray(SessionMessageTable.type, ["user", "assistant"]),
                ),
              )
              .orderBy(desc(SessionMessageTable.seq))
              .limit(3)
              .all()
              .pipe(Effect.orDie)
            const exhausted =
              recent.length === 3 && recent.every((row) => row.type === "assistant" && row.finish === "length")
            if (exhausted)
              return yield* new StepFailedError({
                error: {
                  type: "output-limit",
                  message: "Response still truncated after two output token limit continuations",
                },
              })
            if (outcome.needsContinuation) return true
            yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: CONTINUE_AFTER_OUTPUT_LIMIT })
            assistantMessageID = SessionMessage.ID.create()
          }),
          Fallback: Effect.fnUntraced(function* () {
            assistantMessageID = SessionMessage.ID.create()
            retry = yield* SessionRunnerRetry.make(bus, sessionID)
            recoverContinuation = true
            recoverSignature = true
            mediaRecoveries = MAX_MEDIA_RECOVERIES
          }),
          Compacted: Effect.fnUntraced(function* () {
            recoverOverflow = false
            mediaLimits.clearSession(sessionID)
            assistantMessageID = SessionMessage.ID.create()
          }),
          TrimMedia: Effect.fnUntraced(function* () {
            mediaRecoveries--
          }),
          RequireSignature: Effect.fnUntraced(function* () {
            recoverSignature = false
          }),
          RecoverFull: Effect.fnUntraced(function* () {
            recoverContinuation = false
          }),
        })
        if (completed !== undefined) return completed
      }
    })

    const settleStaleCompactions = Effect.fn("SessionRunner.settleStaleCompactions")(function* (
      sessionID: SessionSchema.ID,
    ) {
      // A process death skips compaction finalizers. Include orphans behind a
      // completed checkpoint, and settle newest first to match event projection.
      const rows = yield* db
        .select()
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            eq(SessionMessageTable.type, "compaction"),
            sql`json_extract(${SessionMessageTable.data}, '$.status') = 'running'`,
          ),
        )
        .orderBy(desc(SessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie)
      for (const row of rows) {
        const message = yield* SessionHistory.decodeMessageRow(row)
        if (message.type !== "compaction") continue
        yield* bus.publish(SessionEvent.Compaction.Failed, {
          sessionID,
          reason: message.reason,
          inputID: message.id,
          error: { type: "compaction.interrupted", message: "Compaction was interrupted" },
        })
      }
    })

    const settleStaleToolCalls = Effect.fn("SessionRunner.settleStaleToolCalls")(function* (
      sessionID: SessionSchema.ID,
    ) {
      for (const message of yield* SessionHistory.incompleteAssistants(db, sessionID)) {
        if (message.type !== "assistant") continue
        for (const tool of message.content) {
          if (tool.type !== "tool" || (tool.state.status !== "streaming" && tool.state.status !== "running")) continue
          const metadata = tool.state.status === "running" ? tool.state.metadata : undefined
          const childID =
            tool.name === "subagent" && typeof metadata?.sessionID === "string" ? metadata.sessionID : undefined
          yield* bus.publish(SessionEvent.Tool.Failed, {
            sessionID,
            assistantMessageID: message.id,
            id: tool.id,
            error: {
              type: "aborted",
              message: `Tool execution interrupted: ${tool.name}${childID ? ` (sessionID: ${childID})` : ""}`,
            },
            ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
            executed: tool.executed === true,
          })
        }
        yield* settleAssistant(sessionID, message.id)
      }
    })

    return Service.of({
      drain: (input) => drain(input).pipe(Effect.annotateSpans("session.id", input.sessionID)),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Bus.node,
    Environment.node,
    Flag.node,
    LocationLifecycle.node,
    Environments.node,
    aiClient,
    SessionContext.node,
    SessionFolds.node,
    SessionFallback.node,
    SessionModelTransport.node,
    SessionStore.node,
    SessionInbox.node,
    SessionCompaction.node,
    Plugin.node,
    PluginHooks.node,
    Job.node,
    SessionTitle.node,
    MediaLimit.node,
    ThinkingSignature.node,
    Snapshot.node,
    PersistentPty.node,
    ServerHandoff.node,
    CodeModeRepl.node,
    ToolOutput.node,
    Database.node,
  ],
})
