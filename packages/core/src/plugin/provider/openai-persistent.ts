export * as OpenAIPersistent from "./openai-persistent.js"

import { SystemPart } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Clock, Effect, Schema, Stream } from "effect"
import { Bus } from "../../bus.js"
import { Config } from "../../config.js"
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
  const config = yield* Config.Service
  const bus = yield* Bus.Service
  const database = yield* Database.Service
  const sessions = yield* Session.Service
  const catalog = yield* Model.Service
  const enabled = () => flags.current().persistent_reasoning.enabled
  yield* flags.changes().pipe(
    Stream.filter((keys) => keys.has("persistent_reasoning")),
    Stream.runForEach(() => ctx.model.reload().pipe(Effect.andThen(ctx.command.reload()))),
    Effect.forkScoped({ startImmediately: true }),
  )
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
      description: "GPT-6.3 Astra · Persistent effort [task | off] / 지속 추론 강도 [작업 | off]",
      execute: Effect.fn("OpenAIPersistent.command")(function* ({ sessionID, prompt, delivery }) {
        if (!(yield* flags.enabled("persistent_reasoning")))
          return yield* Effect.fail(new Error("Enable Persistent in Labs. / 설정 → Labs에서 지속 추론을 켜세요."))
        const { model } = yield* ctx.session.get({ sessionID })
        if (!model || model.providerID !== providerID || !PersistentReasoning.supported(model.id))
          return yield* Effect.fail(
            new Error("Select OpenAI GPT-6.3 Astra first. / 먼저 OpenAI GPT-6.3 Astra를 선택하세요."),
          )
        const text = prompt.text.trim()
        const attached = prompt.files?.length || prompt.agents?.length || prompt.skills?.length
        const turnOn = !!attached || text.toLowerCase() !== "off"
        if (turnOn !== PersistentReasoning.selected(model)) {
          // A queued command must not change the running turn's model.
          if (delivery === "queue" && (yield* sessions.active).has(sessionID))
            return yield* Effect.fail(
              new Error("Send /persistent as steering. / 진행 중인 작업에는 /persistent를 즉시 전송하세요."),
            )
          const effort = turnOn
            ? variant
            : yield* PersistentReasoning.previousVariant(
                database.db,
                sessionID,
                yield* catalog.get(providerID, model.id),
              )
          yield* ctx.session.switchModel({
            sessionID,
            model: Model.Ref.make({ providerID, id: model.id, variant: effort }),
          })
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
            const reason = yield* PersistentReasoning.wait(database.db, bus, flags, config, sessionID, duration_ms)
            return { output: `Wait ${reason} at ${new Date(yield* Clock.currentTimeMillis).toISOString()}` }
          }),
      })
    })
    .pipe(Effect.orDie)
})
