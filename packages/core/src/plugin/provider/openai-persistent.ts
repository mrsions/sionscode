export * as OpenAIPersistent from "./openai-persistent.js"

import { SystemPart } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Clock, Effect, Schema, Stream } from "effect"
import { Agent } from "../../agent.js"
import { Bus } from "../../bus.js"
import { Database } from "../../database/database.js"
import { Flag } from "../../flag.js"
import { Model } from "../../model.js"
import { Provider } from "../../provider.js"
import { Session } from "../../session.js"
import { PersistentReasoning } from "../../session/persistent-reasoning.js"

const providerID = Provider.ID.openai
const variant = Model.VariantID.make("persistent")

export const register = Effect.fnUntraced(function* (ctx: Context) {
  const flags = yield* Flag.Service
  const bus = yield* Bus.Service
  const database = yield* Database.Service
  const sessions = yield* Session.Service
  const agents = yield* Agent.Service
  const enabled = () => flags.current().persistent_reasoning.enabled
  yield* flags.changes().pipe(
    Stream.filter((keys) => keys.has("persistent_reasoning")),
    Stream.runForEach(() =>
      ctx.model.reload().pipe(Effect.andThen(ctx.agent.reload()), Effect.andThen(ctx.command.reload())),
    ),
    Effect.forkScoped({ startImmediately: true }),
  )
  yield* ctx.agent.transform((editor) => {
    if (!enabled()) return
    editor.update(PersistentReasoning.agentID, (item) => {
      item.name = Agent.Name.make("Persistent")
      item.description =
        "GPT-6.3 Astra · Continue working and verifying for up to 24 hours. / 최대 24시간 동안 작업과 검증을 이어갑니다."
      item.mode = "primary"
      item.model = { providerID, id: Model.ID.make("gpt-6.3-astra") }
      item.permissions.push({ action: "question", resource: "*", effect: "allow" })
    })
  })
  yield* ctx.model.transform((models) => {
    for (const model of models.list(providerID)) {
      if (!PersistentReasoning.supported(model.id)) continue
      models.update(providerID, model.id, (draft) => {
        // "disabled" is the Codex wire spelling, not a selectable effort.
        draft.variants = draft.variants.filter((item) => item.id !== "disabled" && item.id !== variant)
        if (enabled()) draft.variants.push({ id: variant, settings: { reasoningSummary: "auto" } })
      })
    }
  })
  yield* ctx.command.transform((editor) => {
    if (!enabled()) return
    editor.add({
      name: "persistent",
      description: "GPT-6.3 Astra · Persistent [task | off] / 지속 추론 [작업 | off]",
      execute: Effect.fn("OpenAIPersistent.command")(function* ({ sessionID, prompt, delivery }) {
        if (!(yield* flags.enabled("persistent_reasoning")))
          return yield* Effect.fail(new Error("Enable Persistent in Labs. / 설정 → Labs에서 지속 추론을 켜세요."))
        const { agent, model } = yield* ctx.session.get({ sessionID })
        const text = prompt.text.trim()
        const attached = prompt.files?.length || prompt.agents?.length || prompt.skills?.length
        const turnOn = !!attached || text.toLowerCase() !== "off"
        const inMode = agent === PersistentReasoning.agentID
        const clearVariant = !turnOn && model && PersistentReasoning.selected(model)
        if (turnOn && model && (model.providerID !== providerID || !PersistentReasoning.supported(model.id)))
          return yield* Effect.fail(new Error(PersistentReasoning.unsupported))
        if (turnOn !== inMode || clearVariant) {
          // A queued command must not change the running turn's selection.
          if (delivery === "queue" && (yield* sessions.active).has(sessionID))
            return yield* Effect.fail(
              new Error("Send /persistent as steering. / 진행 중인 작업에는 /persistent를 즉시 전송하세요."),
            )
          if (turnOn) yield* ctx.session.switchAgent({ sessionID, agent: PersistentReasoning.agentID })
          else if (inMode) {
            const previous = yield* PersistentReasoning.previousAgent(database.db, sessionID)
            const target = previous && (yield* agents.get(previous))
            yield* ctx.session.switchAgent({ sessionID, agent: target?.id ?? Agent.defaultID })
          }
          if (clearVariant)
            yield* ctx.session.switchModel({ sessionID, model: Model.Ref.make({ providerID, id: model.id }) })
        }
        if (turnOn && (attached || (text && text.toLowerCase() !== "on")))
          yield* ctx.session.prompt({ ...prompt, sessionID, delivery })
      }),
    })
  })
  yield* ctx.session.hook(
    "experimental.model.resolve",
    (event) =>
      Effect.sync(() => {
        // Override the primary request only. The session retains its ordinary effort when switching modes.
        if (
          enabled() &&
          event.kind === "primary" &&
          event.agent === PersistentReasoning.agentID &&
          PersistentReasoning.supported(event.model.id)
        ) {
          event.model = Model.Ref.make({ ...event.model, variant })
          return
        }
        // Keep saved sessions usable when Labs is switched off. Auxiliary calls have their own budget.
        if (!PersistentReasoning.selected(event.model) || (enabled() && event.kind === "primary")) return
        event.model = Model.Ref.make({ providerID: event.model.providerID, id: event.model.id })
      }),
    { providerID },
  )
  yield* ctx.session.hook(
    "context",
    (event) =>
      Effect.sync(() => {
        if (!enabled() || !PersistentReasoning.selected(event.model)) {
          delete event.tools.persistent_wait
          return
        }
        event.options.persistentReasoning = true
        event.system.push(SystemPart.make(PersistentReasoning.prompt))
      }),
    { providerID },
  )
  yield* ctx.tool
    .transform((editor) => {
      if (!enabled()) return
      editor.add({
        name: "persistent_wait",
        options: { codemode: false },
        description:
          "Wait between checks for a requested task. Wakes early on steering. Use only when no other useful work is ready.",
        input: Schema.Struct({
          duration_ms: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 43_200_000 })),
        }),
        output: Schema.String,
        execute: ({ duration_ms }, { sessionID }) =>
          Effect.gen(function* () {
            const reason = yield* PersistentReasoning.wait(database.db, bus, flags, sessionID, duration_ms)
            return { output: `Wait ${reason} at ${new Date(yield* Clock.currentTimeMillis).toISOString()}` }
          }),
      })
    })
    .pipe(Effect.orDie)
})
