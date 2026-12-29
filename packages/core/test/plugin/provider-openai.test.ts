import { Money } from "@opencode/schema/money"
import { Agent } from "@opencode/core/agent"
import { Session } from "@opencode/core/session"
import { ai, LanguageModel, Message } from "@opencode/ai/effect"
import { compileRequest } from "@opencode/ai/testing"
import { openai } from "@opencode/ai/providers/openai"
import { describe, expect } from "bun:test"
import { Clock, Context, DateTime, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientResponse } from "effect/http"
import { Document, Event, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Config } from "@opencode/core/config"
import { Command } from "@opencode/core/command"
import { Database } from "@opencode/core/database/database"
import { Flag } from "@opencode/core/flag"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { ModelsDev } from "@opencode/core/models-dev"
import { Bus } from "@opencode/core/bus"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { AgentPlugin } from "@opencode/core/plugin/agent"
import { PlanPlugin } from "@opencode/core/plugin/plan"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { ChatGPTPlugin } from "@opencode/core/plugin/provider/chatgpt"
import { GithubCopilotPlugin } from "@opencode/core/plugin/provider/github-copilot"
import { OpenAIPlugin } from "@opencode/core/plugin/provider/openai"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { PersistentReasoning } from "@opencode/core/session/persistent-reasoning"
import { Tool } from "@opencode/core/tool"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { advance, drain, trackSleeps } from "../lib/clock"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const addPlugin = Effect.fn(function* () {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin, "test")
  yield* OpenAIPlugin.effect(host)
})

// A catalog whose OpenAI entry carries the given subscription model lists; `lists.current` can be swapped before a refresh.
const subscriptionCatalog = (lists: { current: Record<string, readonly string[]> }) =>
  ModelsDev.Service.of({
    get: () =>
      Effect.sync(() => [
        {
          info: {
            id: Provider.ID.openai,
            name: "OpenAI",
            activation: "auto",
            package: "@opencode/ai/providers/openai",
          },
          models: [],
          environment: [],
          subscriptions: lists.current,
        },
      ]),
    refresh: () => Effect.void,
  })

const addGithubCopilotPlugin = Effect.fn(function* () {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin, "test")
  yield* GithubCopilotPlugin.effect(host)
})

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Expected value")
  return value
}

const request = Effect.fn(function* (
  providerID: Provider.ID,
  baseURL: string,
  sessionID = Session.ID.make("ses_test"),
) {
  const hooks = yield* PluginHooks.Service
  const event = yield* hooks.trigger("session", "model.request", {
    sessionID,
    agent: Agent.ID.make("build"),
    model: Model.Ref.make({ providerID, id: Model.ID.make("gpt-5.5") }),
    kind: "primary",
    baseURL,
    headers: {},
  })
  return {
    baseURL: event.baseURL,
    headers: event.headers,
    hasHttpHooks:
      (yield* hooks.has("session", "http.request", providerID)) ||
      (yield* hooks.has("session", "http.response", providerID)),
  }
})

const setPersistent = Effect.fnUntraced(function* (enabled: boolean) {
  const config = yield* Config.Test
  const bus = yield* Bus.Service
  const experimental = new ConfigExperimental.Info({ persistent_reasoning: enabled })
  yield* config.setEntries([new Document({ type: "document", info: new Info({ experimental }) })])
  yield* bus.publish(Event.Updated, {})
  yield* drain
})

describe("OpenAIPlugin", () => {
  it.effect("offers Persistent as an Astra effort after opt-in and preserves the agent and previous effort", () =>
    Effect.gen(function* () {
      const catalog = yield* Provider.Service
      const models = yield* Model.Service
      const hooks = yield* PluginHooks.Service
      const tools = yield* Tool.Service
      const commands = yield* Command.Service
      const agents = yield* Agent.Service
      const plugin = yield* Plugin.Service
      yield* AgentPlugin.Plugin.effect(yield* PluginHost.make(plugin, "build"))
      yield* PlanPlugin.Plugin.effect(yield* PluginHost.make(plugin, "plan"))
      const modes = agents
        .list()
        .pipe(
          Effect.map((items) =>
            items.filter((item) => item.mode === "primary" && !item.hidden).map((item) => String(item.name)),
          ),
        )
      const providerID = Provider.ID.openai
      const astra = Model.ID.make("gpt-6.3-astra")
      const fast = Model.ID.make("gpt-6.3-astra-fast")
      const other = Model.ID.make("gpt-6.2-astra")
      const credentials = yield* Credential.Service
      yield* catalog.transform((catalog) => {
        catalog.update(providerID, (draft) => {
          draft.package = "@opencode/ai/providers/openai"
        })
        for (const id of [astra, fast, other])
          catalog.models.update(providerID, id, (draft) => {
            draft.variants = ["high", "disabled"].map((id) => ({ id: Model.VariantID.make(id), settings: {} }))
          })
      })
      yield* credentials.create({
        integrationID: Integration.ID.make("openai"),
        value: Credential.Key.make({ type: "key", key: "sk-test" }),
      })
      yield* addPlugin()
      const variants = (id: Model.ID) =>
        models
          .get(providerID, id)
          .pipe(Effect.map((model) => required(model).variants.map((variant) => String(variant.id))))
      const hasWait = tools.list().pipe(Effect.map((items) => items.some((tool) => tool.name === "persistent_wait")))
      const model = Model.Ref.make({ providerID, id: astra, variant: Model.VariantID.make("persistent") })
      const base = { sessionID: Session.ID.make("ses_test"), agent: Agent.ID.make("build"), model }
      const resolve = (kind: "primary" | "compaction") =>
        hooks.trigger("session", "experimental.model.resolve", { ...base, kind })
      const context = () =>
        hooks.trigger("session", "context", { ...base, options: {}, tools: {}, system: [], messages: [] })

      expect(yield* variants(astra)).toEqual(["high"])
      expect(yield* hasWait).toBe(false)
      expect(yield* commands.get("persistent")).toBeUndefined()
      expect(yield* modes).toEqual(["Build", "Plan"])
      yield* setPersistent(true)
      expect(yield* modes).toEqual(["Build", "Plan"])
      expect(yield* variants(astra)).toEqual(["high", "persistent"])
      expect(yield* variants(fast)).toContain("persistent")
      expect(yield* variants(other)).not.toContain("persistent")
      expect(yield* hasWait).toBe(true)
      expect((yield* resolve("primary")).model.variant).toBe(model.variant)
      expect((yield* resolve("compaction")).model.variant).toBeUndefined()
      const enabled = yield* context()
      expect(enabled.options.persistentReasoning).toBe(true)
      expect(enabled.system.at(-1)?.text).toContain("<persistent_mode>")

      const sessions = yield* Session.Service
      const location = yield* Location.Service
      const ordinary = Model.Ref.make({ providerID, id: fast, variant: Model.VariantID.make("high") })
      const { id: sessionID } = yield* sessions.create({
        location: { directory: location.directory },
        agent: Agent.ID.make("plan"),
        model: ordinary,
      })
      const command = (text: string) =>
        commands.execute({ name: "persistent", invocation: { sessionID, prompt: { text }, delivery: "steer" } })
      yield* command("")
      const running = yield* sessions.get(sessionID)
      expect(running.agent).toBe(Agent.ID.make("plan"))
      expect(running.model).toEqual({ ...model, id: fast })
      const route = (kind: "primary" | "compaction") =>
        hooks.trigger("session", "experimental.model.resolve", {
          sessionID,
          agent: required(running.agent),
          model: required(running.model),
          kind,
        })
      expect((yield* route("primary")).model).toEqual({ ...model, id: fast })
      expect((yield* route("compaction")).model).toEqual({ providerID, id: fast })
      yield* command("on")
      yield* command("off")
      const restored = yield* sessions.get(sessionID)
      expect(restored.agent).toBe(Agent.ID.make("plan"))
      expect(restored.model).toEqual(ordinary)
      expect(yield* sessions.inbox(sessionID)).toHaveLength(0)

      // Selecting a different model with Persistent must never bring the old model back.
      yield* sessions.switchModel({ sessionID, model })
      yield* command("off")
      expect((yield* sessions.get(sessionID)).model).toEqual({
        providerID,
        id: astra,
        variant: Model.VariantID.make("default"),
      })

      yield* setPersistent(false)
      expect(yield* modes).toEqual(["Build", "Plan"])
      expect((yield* route("primary")).model).toEqual({ providerID, id: fast })
      expect(yield* variants(astra)).toEqual(["high"])
      expect(yield* hasWait).toBe(false)
      expect(yield* commands.get("persistent")).toBeUndefined()
      expect((yield* resolve("primary")).model.variant).toBeUndefined()
      expect((yield* context()).options.persistentReasoning).toBeUndefined()
    }),
  )

  it.effect("starts Persistent through ChatGPT token sharing and reserves the hosted clock for API keys", () =>
    Effect.gen(function* () {
      const catalog = yield* Provider.Service
      const credentials = yield* Credential.Service
      const plugin = yield* Plugin.Service
      const resolver = yield* ModelResolver.Service
      const requests = yield* SessionModelRequest.Service
      const sessions = yield* Session.Service
      const location = yield* Location.Service
      const providerID = Provider.ID.openai
      const id = Model.ID.make("gpt-6.3-astra")
      yield* catalog.transform((editor) => {
        editor.update(providerID, (provider) => {
          provider.package = "@opencode/ai/providers/openai/responses"
        })
        editor.models.update(providerID, id, (model) => {
          model.modelID = id
        })
      })
      yield* credentials.create({
        integrationID: Integration.ID.make("openai"),
        value: Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("chatgpt-token-sharing"),
          access: "chatgpt-token",
          refresh: "refresh",
          expires: Date.now() + 60_000,
          metadata: { clientID: "oaiapp_issued" },
        }),
      })
      const key = yield* credentials.create({
        integrationID: Integration.ID.make("openai"),
        value: Credential.Key.make({ type: "key", key: "sk-test" }),
        activate: false,
      })
      const http = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({}, { status: 404 }))),
      )
      yield* ChatGPTPlugin.effect(yield* PluginHost.make(plugin, ChatGPTPlugin.id)).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
      )
      yield* addPlugin()
      yield* setPersistent(true)
      const ref = Model.Ref.make({ providerID, id, variant: Model.VariantID.make("persistent") })
      const agent = Agent.ID.make("build")
      const session = yield* sessions.create({ location: { directory: location.directory }, agent, model: ref })
      const compile = Effect.fnUntraced(function* (account?: string) {
        const model = required(yield* resolver.resolve(ref, account ? { model: ref, account } : undefined))
        const prepared = yield* requests.primary({
          session,
          agent,
          model,
          system: [],
          messages: [Message.user("Check.")],
        })
        expect(prepared.request.model.api.baseURL).toBe("https://api.openai.com/v1")
        return (yield* compileRequest(prepared.request)).body
      })
      const sharing = yield* compile()
      expect(sharing.tools ?? []).not.toContainEqual({ type: "clock" })
      expect(sharing.reasoning).toEqual({ effort: "disabled", summary: "auto" })
      expect(sharing.store).toBe(false)
      expect(sharing.input.at(-1)).toMatchObject({
        role: "developer",
        content: expect.stringContaining("<current_time_reminder>"),
      })

      const api = yield* compile(`credential:${key.id}`)
      expect(api.tools).toContainEqual({ type: "clock" })
      expect(api.reasoning).toEqual({ experimental: { persistent: { deadline: "24h" } }, summary: "auto" })
      expect(api.input.at(-1)).toMatchObject({ role: "user" })
    }).pipe(
      Effect.provide(ModelResolver.layer),
      Effect.provide(SessionModelRequest.layer),
      Effect.provideService(
        ModelsDev.Service,
        subscriptionCatalog({ current: { "openai-chatgpt": ["gpt-6.3-astra"] } }),
      ),
      Effect.provideService(SessionModelTransport.Service, {
        context: () => Context.empty(),
        close: () => Effect.void,
        closeAll: Effect.void,
      }),
    ),
  )

  it.effect("applies a 30-day limit from the original prompt and wakes a pending wait when the limit changes", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const bus = yield* Bus.Service
      const flags = yield* Flag.Service
      const config = yield* Config.Test
      const sessions = yield* Session.Service
      const location = yield* Location.Service
      const inbox = yield* SessionInbox.Service
      const { id: sessionID } = yield* sessions.create({ location: { directory: location.directory } })
      const global = new Document({
        type: "document",
        info: new Info({ experimental: new ConfigExperimental.Info({ persistent_reasoning: true }) }),
      })
      const project = (hours: number) =>
        new Document({ type: "document", info: new Info({ persistent_max_hours: hours }) })
      yield* config.setEntries([global, project(720)])
      yield* bus.publish(Event.Updated, {})
      yield* drain
      const prompt = yield* inbox.admit({
        sessionID,
        id: SessionMessage.ID.create(),
        item: { type: "user", delivery: "steer", payload: { text: "Monitor" } },
      })
      yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: prompt.id })
      const start = yield* Clock.currentTimeMillis
      const cutoff = PersistentReasoning.maxHours(config).pipe(
        Effect.flatMap((hours) => PersistentReasoning.deadline(db, sessionID, hours)),
      )
      const end = start + 30 * 86_400_000
      expect(yield* cutoff).toBe(end)
      // Advance only the wait's clock, not a month of unrelated plugin maintenance timers.
      const clock = yield* TestClock.make()
      yield* clock.setTime(start + 25 * 3_600_000)
      const wait = PersistentReasoning.wait(db, bus, flags, config, sessionID, 60_000).pipe(
        Effect.provideService(Clock.Clock, clock),
      )
      const pending = yield* wait.pipe(Effect.forkScoped({ startImmediately: true }))
      yield* drain
      expect(pending.pollUnsafe()).toBeUndefined()
      yield* config.setEntries([global, project(1)])
      yield* bus.publish(Event.Updated, {})
      yield* advance(() => pending.pollUnsafe() !== undefined)
      expect(yield* Fiber.join(pending)).toBe("interrupted")
      expect(yield* cutoff).toBe(start + 3_600_000)
      expect(yield* wait).toBe("expired")
      yield* config.setEntries([global, project(720)])
      yield* clock.setTime(end)
      expect(yield* cutoff).toBe(end)
      expect(yield* wait).toBe("expired")
    }),
  )

  it.effect("wakes a persistent wait on steering, preserving inbox ownership and the original deadline", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const bus = yield* Bus.Service
      const flags = yield* Flag.Service
      const sessions = yield* Session.Service
      const location = yield* Location.Service
      const inbox = yield* SessionInbox.Service
      const { id: sessionID } = yield* sessions.create({ location: { directory: location.directory } })
      yield* setPersistent(true)
      const admit = (delivery: "queue" | "steer") =>
        inbox.admit({
          sessionID,
          id: SessionMessage.ID.create(),
          item: { type: "user", delivery, payload: { text: "Check" } },
        })
      const first = yield* admit("steer")
      yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: first.id })
      const config = yield* Config.Service
      const hours = yield* PersistentReasoning.maxHours(config)
      expect(hours).toBe(24)
      const cutoff = yield* PersistentReasoning.deadline(db, sessionID, hours)
      const wait = PersistentReasoning.wait(db, bus, flags, config, sessionID, 60_000)
      const pending = yield* wait.pipe(Effect.forkScoped({ startImmediately: true }))
      const queued = yield* admit("queue")
      yield* drain
      expect(pending.pollUnsafe()).toBeUndefined()
      // Publish the committed change directly: steerInbox would also start a separate runner in this fixture.
      yield* bus.publish(SessionEvent.InboxDeliveryChanged, { sessionID, inboxID: queued.id, delivery: "steer" })
      yield* advance(() => pending.pollUnsafe() !== undefined)
      expect(yield* Fiber.join(pending)).toBe("interrupted")
      expect(yield* SessionInbox.has(db, sessionID, "steer")).toBe(true)
      expect(yield* wait).toBe("interrupted")
      expect((yield* sessions.inbox(sessionID)).map((item) => item.id)).toEqual([queued.id])
      yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: queued.id })
      expect(yield* PersistentReasoning.deadline(db, sessionID, hours)).toBe(cutoff)
      const astra = { providerID: Provider.ID.openai, id: Model.ID.make("gpt-6.3-astra") }
      const active = Model.Ref.make({ ...astra, variant: Model.VariantID.make("persistent") })
      yield* sessions.switchModel({ sessionID, model: active })
      const waiting = yield* wait.pipe(Effect.forkScoped({ startImmediately: true }))
      yield* drain
      expect(waiting.pollUnsafe()).toBeUndefined()
      yield* sessions.switchModel({ sessionID, model: Model.Ref.make(astra) })
      yield* advance(() => waiting.pollUnsafe() !== undefined)
      expect(yield* Fiber.join(waiting)).toBe("interrupted")
      expect(yield* wait).toBe("interrupted")
      yield* sessions.switchModel({ sessionID, model: active })
      yield* TestClock.setTime(cutoff - 30_000)
      const sleeps = yield* trackSleeps
      const last = yield* wait.pipe(
        Effect.provideService(Clock.Clock, sleeps.clock),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* advance(() => sleeps.pending() === 1 || last.pollUnsafe() !== undefined)
      expect(sleeps.pending()).toBe(1)
      expect(yield* PersistentReasoning.deadline(db, sessionID, hours)).toBe(cutoff)
      yield* TestClock.setTime(cutoff)
      expect(yield* Fiber.join(last)).toBe("expired")
      expect(yield* wait).toBe("expired")
    }),
  )

  it.effect("renews an unfinished persistent turn on the next user prompt, never on a steer", () =>
    Effect.gen(function* () {
      const model = openai({ apiKey: "test" }).model("gpt-6.3-astra")
      const metadataKey = model.api.metadataKey ?? model.provider
      const time = { created: DateTime.makeUnsafe(0) }
      const restart = SessionMessage.User.make({ id: SessionMessage.ID.create(), time, text: "Resume" })
      const steer = SessionMessage.User.make({ id: SessionMessage.ID.create(), time, text: "Focus on Windows" })
      const timing = { type: "reasoning_deadline", id: "rd_1", deadline: "2026-12-28T00:00:00Z", reason: "activated" }
      const transcript = {
        metadataKey,
        system: [],
        messages: [
          Message.assistant({ type: "reasoning", text: "", native: { [metadataKey]: { timing } } }),
          Message.make({ role: "user", id: restart.id, content: restart.text }),
          Message.make({ role: "user", id: steer.id, content: steer.text }),
        ],
      }
      const idle = SessionMessage.Idle.make({ id: SessionMessage.ID.create(), time, outcome: "interrupted" })
      PersistentReasoning.prepare(transcript, [idle, restart, steer], Date.parse("2026-12-29T00:00:00Z"))
      const { body } = yield* compileRequest(
        ai.request({
          model,
          messages: transcript.messages,
          system: transcript.system,
          native: { persistentReasoning: true },
        }),
      )
      expect(body.input).toMatchObject([
        { role: "developer", content: expect.stringContaining("2026-12-29T00:00:00.000Z") },
        timing,
        { type: "configuration_update", reasoning: { experimental: { persistent: { deadline: "24h" } } } },
        { role: "user" },
        { role: "user" },
      ])
    }),
  )

  it.effect("registers browser and headless ChatGPT OAuth methods", () =>
    Effect.gen(function* () {
      yield* addPlugin()
      const integrations = yield* Integration.Service
      expect((yield* integrations.get(Integration.ID.make("openai")))?.methods).toEqual([
        {
          id: Integration.MethodID.make("chatgpt-browser"),
          type: "oauth",
          label: "Codex browser (legacy)",
        },
        {
          id: Integration.MethodID.make("chatgpt-headless"),
          type: "oauth",
          label: "Codex device code (legacy)",
        },
      ])
    }),
  )

  it.effect(
    "filters the OpenAI catalog to codex-eligible models under a ChatGPT connection when the catalog's Codex list is empty",
    () =>
      Effect.gen(function* () {
        const catalog = yield* Provider.Service
        const models = yield* Model.Service
        const credentials = yield* Credential.Service
        yield* catalog.transform((catalog) => {
          catalog.update(Provider.ID.openai, (draft) => {
            draft.package = "@opencode/ai/providers/openai"
          })
          catalog.models.update(Provider.ID.openai, Model.ID.make("gpt-5.5"), () => {})
          catalog.models.update(Provider.ID.openai, Model.ID.make("gpt-5.3-codex-spark"), () => {})
          catalog.models.update(Provider.ID.openai, Model.ID.make("gpt-5.6-sol"), (model) => {
            model.limit = { context: 1_050_000, input: 922_000, output: 128_000 }
            model.cost = [
              {
                input: Money.USDPerMillionTokens.make(1),
                output: Money.USDPerMillionTokens.make(2),
                cache: {
                  read: Money.USDPerMillionTokens.make(0.1),
                  write: Money.USDPerMillionTokens.zero,
                },
              },
            ]
          })
          catalog.models.update(Provider.ID.openai, Model.ID.make("gpt-5.5-pro"), () => {})
          catalog.models.update(Provider.ID.openai, Model.ID.make("gpt-5.4"), (model) => {
            model.limit = { context: 1_050_000, input: 922_000, output: 64_000 }
          })
          catalog.models.update(Provider.ID.openai, Model.ID.make("gpt-5.4-pro"), (model) => {
            model.modelID = Model.ID.make("gpt-5.4")
            model.body = { reasoning: { mode: "pro" } }
          })
          catalog.models.update(Provider.ID.openai, Model.ID.make("gpt-5.6"), () => {})
          catalog.models.update(Provider.ID.openai, Model.ID.make("gpt-4.1"), () => {})
          catalog.models.update(Provider.ID.openai, Model.ID.make("gpt-6-astra"), (model) => {
            model.limit = { context: 1_050_000, input: 922_000, output: 128_000 }
          })
          catalog.models.update(Provider.ID.openai, Model.ID.make("gpt-5.10"), (model) => {
            model.limit = { context: 1_050_000, input: 922_000, output: 128_000 }
          })
          catalog.models.update(Provider.ID.openai, Model.ID.make("gpt-5"), () => {})
          catalog.models.update(Provider.ID.openai, Model.ID.make("gpt-5.04-astra"), () => {})
          catalog.models.update(Provider.ID.openai, Model.ID.make("gpt-4.99"), () => {})
          catalog.models.update(Provider.ID.openai, Model.ID.make("gpt-image-1.5"), (model) => {
            model.type = "image"
          })
          catalog.models.update(Provider.ID.openai, Model.ID.make("gpt-image-2"), (model) => {
            model.type = "image"
            model.cost = [
              {
                input: Money.USDPerMillionTokens.make(8),
                output: Money.USDPerMillionTokens.make(30),
                cache: { read: Money.USDPerMillionTokens.zero, write: Money.USDPerMillionTokens.zero },
              },
            ]
          })
        })
        yield* credentials.create({
          integrationID: Integration.ID.make("openai"),
          value: Credential.OAuth.make({
            type: "oauth",
            methodID: Integration.MethodID.make("chatgpt-browser"),
            access: "chatgpt-token",
            refresh: "refresh",
            expires: Date.now() + 60_000,
            metadata: { accountID: "acct_123" },
          }),
        })
        yield* addPlugin().pipe(
          Effect.provideService(ModelsDev.Service, subscriptionCatalog({ current: { "openai-codex": [] } })),
        )

        const direct = yield* request(Provider.ID.openai, "https://api.openai.com/v1")
        const custom = yield* request(Provider.ID.make("custom-openai"), "https://custom.example/v1")
        const proxy = yield* request(Provider.ID.openai, "https://proxy.example/v1?region=us")

        const provider = required(yield* catalog.get(Provider.ID.openai))
        expect(provider.package).toBe("@opencode/ai/providers/openai")
        expect(provider.settings).toMatchObject({ baseURL: "https://chatgpt.com/backend-api/codex" })
        expect(provider.settings?.encoding).toBe("zstd")
        expect(provider.headers).toMatchObject({
          originator: "opencode",
          "chatgpt-account-id": "acct_123",
          "x-codex-beta-features": "remote_compaction_v2",
        })
        expect(direct.baseURL).toBe("https://chatgpt.com/backend-api/codex")
        expect(direct.headers).toMatchObject({ originator: "opencode", "session-id": "ses_test" })
        expect(direct.hasHttpHooks).toBe(false)
        expect(custom.headers).not.toHaveProperty("originator")
        expect(proxy.baseURL).toBe("https://proxy.example/v1?region=us")
        expect(proxy.headers).toMatchObject({ originator: "opencode", "session-id": "ses_test" })
        const sessions = yield* Session.Service
        const location = yield* Location.Service
        const parent = yield* sessions.create({ location: { directory: location.directory } })
        const child = yield* sessions.create({ parentID: parent.id })
        const childRequest = yield* request(Provider.ID.openai, "https://api.openai.com/v1", child.id)
        expect(childRequest.headers).toMatchObject({ "session-id": parent.id })
        const eligible = required(yield* models.get(Provider.ID.openai, Model.ID.make("gpt-5.6-sol")))
        expect(eligible.package).toBe("@opencode/ai/providers/openai")
        expect(eligible.headers).toMatchObject({ originator: "opencode", "chatgpt-account-id": "acct_123" })
        expect(eligible.cost).toEqual([])
        expect(eligible.limit).toEqual({ context: 1_050_000, input: 922_000, output: 128_000 })
        expect(eligible.enabled).toBe(true)
        expect(required(yield* models.get(Provider.ID.openai, Model.ID.make("gpt-5.5"))).enabled).toBe(false)
        expect(required(yield* models.get(Provider.ID.openai, Model.ID.make("gpt-5.3-codex-spark"))).enabled).toBe(
          false,
        )
        expect(required(yield* models.get(Provider.ID.openai, Model.ID.make("gpt-5.5-pro"))).enabled).toBe(false)
        expect(required(yield* models.get(Provider.ID.openai, Model.ID.make("gpt-5.4-pro"))).enabled).toBe(false)
        expect(required(yield* models.get(Provider.ID.openai, Model.ID.make("gpt-5.4"))).enabled).toBe(false)
        expect(required(yield* models.get(Provider.ID.openai, Model.ID.make("gpt-5.6"))).enabled).toBe(false)
        expect(required(yield* models.get(Provider.ID.openai, Model.ID.make("gpt-4.1"))).enabled).toBe(false)
        expect(required(yield* models.get(Provider.ID.openai, Model.ID.make("gpt-6-astra"))).enabled).toBe(true)
        expect(required(yield* models.get(Provider.ID.openai, Model.ID.make("gpt-5.10"))).enabled).toBe(true)
        expect(required(yield* models.get(Provider.ID.openai, Model.ID.make("gpt-5"))).enabled).toBe(false)
        expect(required(yield* models.get(Provider.ID.openai, Model.ID.make("gpt-5.04-astra"))).enabled).toBe(false)
        expect(required(yield* models.get(Provider.ID.openai, Model.ID.make("gpt-4.99"))).enabled).toBe(false)
        // Only the image model the Codex client uses is offered, covered by the subscription.
        const images = (yield* models.available(["image"])).filter((model) => model.providerID === Provider.ID.openai)
        expect(images.map((model) => model.id)).toEqual([Model.ID.make("gpt-image-2")])
        expect(images[0]?.cost).toEqual([])
      }),
  )

  it.effect("offers only the catalog's Codex list under a ChatGPT connection, and follows its refreshes", () =>
    Effect.gen(function* () {
      const catalog = yield* Provider.Service
      const models = yield* Model.Service
      const credentials = yield* Credential.Service
      const bus = yield* Bus.Service
      yield* catalog.transform((catalog) => {
        catalog.update(Provider.ID.openai, (draft) => {
          draft.package = "@opencode/ai/providers/openai"
        })
        for (const id of ["gpt-5.5", "gpt-6-sol", "gpt-6-sol-fast", "gpt-6-sol-pro", "gpt-7"])
          catalog.models.update(Provider.ID.openai, Model.ID.make(id), () => {})
        catalog.models.update(Provider.ID.openai, Model.ID.make("gpt-image-2"), (model) => {
          model.type = "image"
        })
      })
      yield* credentials.create({
        integrationID: Integration.ID.make("openai"),
        value: Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("chatgpt-browser"),
          access: "chatgpt-token",
          refresh: "refresh",
          expires: Date.now() + 60_000,
          metadata: { accountID: "acct_123" },
        }),
      })
      const lists = { current: { "openai-codex": ["gpt-5.5", "gpt-6-sol", "gpt-6-sol-fast", "gpt-image-2"] } }
      const plugin = yield* Plugin.Service
      const host = yield* PluginHost.make(plugin, "test")
      yield* OpenAIPlugin.effect(host).pipe(Effect.provideService(ModelsDev.Service, subscriptionCatalog(lists)))
      const enabled = (id: string) =>
        models.get(Provider.ID.openai, Model.ID.make(id)).pipe(Effect.map((model) => required(model).enabled))

      // The list wins over the version rule: gpt-5.5 is listed and gpt-7 isn't.
      expect(yield* enabled("gpt-5.5")).toBe(true)
      expect(yield* enabled("gpt-6-sol-fast")).toBe(true)
      expect(yield* enabled("gpt-6-sol-pro")).toBe(false)
      expect(yield* enabled("gpt-7")).toBe(false)
      const images = (yield* models.available(["image"])).filter((model) => model.providerID === Provider.ID.openai)
      expect(images.map((model) => model.id)).toEqual([Model.ID.make("gpt-image-2")])
      expect(required(yield* models.get(Provider.ID.openai, Model.ID.make("gpt-6-sol"))).cost).toEqual([])

      lists.current = { "openai-codex": ["gpt-7"] }
      yield* bus.publish(ModelsDev.Event.Refreshed, {})
      yield* drain
      expect(yield* enabled("gpt-7")).toBe(true)
      expect(yield* enabled("gpt-5.5")).toBe(false)
    }),
  )

  it.effect("keeps the full OpenAI catalog under an API key connection", () =>
    Effect.gen(function* () {
      const catalog = yield* Provider.Service
      const models = yield* Model.Service
      const credentials = yield* Credential.Service
      yield* catalog.transform((catalog) => {
        catalog.update(Provider.ID.openai, (draft) => {
          draft.package = "@opencode/ai/providers/openai"
        })
        catalog.models.update(Provider.ID.openai, Model.ID.make("gpt-5.5"), (model) => {
          model.limit = { context: 1_050_000, input: 922_000, output: 128_000 }
        })
        catalog.models.update(Provider.ID.openai, Model.ID.make("gpt-4.1"), () => {})
      })
      yield* credentials.create({
        integrationID: Integration.ID.make("openai"),
        value: Credential.Key.make({ type: "key", key: "sk-test" }),
      })
      yield* addPlugin()

      const direct = yield* request(Provider.ID.openai, "https://api.openai.com/v1")

      const provider = required(yield* catalog.get(Provider.ID.openai))
      const model = required(yield* models.get(Provider.ID.openai, Model.ID.make("gpt-5.5")))
      expect(model.package).toBe("@opencode/ai/providers/openai")
      expect(model.enabled).toBe(true)
      expect(model.limit).toEqual({ context: 1_050_000, input: 922_000, output: 128_000 })
      expect(provider.settings?.transport).toBe("websocket")
      expect(provider.settings?.encoding).toBeUndefined()
      expect(model.settings?.transport).toBeUndefined()
      expect(direct.headers).not.toHaveProperty("originator")
      expect(direct.baseURL).toBe("https://api.openai.com/v1")
      expect(provider.headers).not.toHaveProperty("x-codex-beta-features")
      expect(direct.hasHttpHooks).toBe(false)
      expect(provider.headers).not.toHaveProperty("originator")
      expect(required(yield* models.get(Provider.ID.openai, Model.ID.make("gpt-4.1"))).enabled).toBe(true)
    }),
  )

  it.effect("reloads providers on a switch only when the ChatGPT login changes", () =>
    Effect.gen(function* () {
      const catalog = yield* Provider.Service
      const credentials = yield* Credential.Service
      yield* catalog.transform((catalog) => {
        catalog.update(Provider.ID.openai, () => {})
      })
      const first = yield* credentials.create({
        integrationID: Integration.ID.make("openai"),
        value: Credential.Key.make({ type: "key", key: "sk-first" }),
      })
      yield* addPlugin()
      const folds = { count: 0 }
      yield* catalog.transform(() => {
        folds.count++
      })
      const before = folds.count

      yield* credentials.create({
        integrationID: Integration.ID.make("openai"),
        value: Credential.Key.make({ type: "key", key: "sk-second" }),
      })
      yield* credentials.activate(first.id)
      yield* drain
      expect(folds.count).toBe(before)

      yield* credentials.create({
        integrationID: Integration.ID.make("openai"),
        value: Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("chatgpt-browser"),
          access: "chatgpt-token",
          refresh: "refresh",
          expires: Date.now() + 60_000,
          metadata: { accountID: "acct_123" },
        }),
      })
      yield* drain
      expect(folds.count).toBeGreaterThan(before)
      expect(required(yield* catalog.get(Provider.ID.openai)).headers).toMatchObject({
        "chatgpt-account-id": "acct_123",
      })
    }),
  )

  it.effect("omits the default output limit from OpenAI steps and compaction", () =>
    Effect.gen(function* () {
      yield* addPlugin()
      const hooks = yield* PluginHooks.Service
      const maxTokens = (providerID: Provider.ID) =>
        Effect.gen(function* () {
          const draft = {
            sessionID: Session.ID.make("ses_test"),
            model: Model.Ref.make({ providerID, id: Model.ID.make("gpt-5.5") }),
            system: [],
            messages: [],
            options: { maxTokens: 128_000 },
          }
          const events = [
            yield* hooks.trigger("session", "context", { ...draft, agent: Agent.ID.make("build"), tools: {} }),
            yield* hooks.trigger("session", "compaction", { ...draft, agent: Agent.ID.make("build"), tools: {} }),
          ]
          return events.map((event) => event.options.maxTokens)
        })

      expect(yield* maxTokens(Provider.ID.openai)).toEqual([undefined, undefined])
      expect(yield* maxTokens(Provider.ID.azure)).toEqual([128_000, 128_000])
    }),
  )

  it.effect("selects WebSocket only from explicit policy", () =>
    Effect.gen(function* () {
      const credentials = yield* Credential.Service
      yield* credentials.create({
        integrationID: Integration.ID.make("openai"),
        value: Credential.Key.make({ type: "key", key: "sk-test" }),
      })
      yield* addPlugin()
      yield* addGithubCopilotPlugin()
      const transport = SessionModelTransport.Service.of({
        context: () => Context.empty(),
        close: () => Effect.void,
        closeAll: Effect.void,
      })
      const sessionID = Session.ID.make("ses_websocket_hooks")
      const agentID = Agent.ID.make("build")
      const api = openai().model("gpt-5.5").api
      const prepare = (preference?: Provider.Transport) =>
        Effect.gen(function* () {
          const model = SessionRunnerModel.resolved(
            LanguageModel.make({ id: "gpt-5.5", provider: Provider.ID.azure, api }),
            {
              capabilities: { tools: true, input: ["text"], output: ["text"] },
              cost: [],
              limit: { context: 200_000, output: 32_000 },
              transport: preference,
            },
          )
          const requests = yield* SessionModelRequest.Service
          return yield* requests.primary({
            session: Session.Info.make({
              id: sessionID,
              projectID: Project.ID.global,
              cost: Money.USD.zero,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
              location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
            }),
            agent: agentID,
            model,
            tools: { definitions: [], execute: () => Effect.die("unused tool execution") },
            system: [],
            messages: [],
            webSocket: "session",
          })
        }).pipe(
          Effect.provide(SessionModelRequest.layer),
          Effect.provideService(SessionModelTransport.Service, transport),
        )

      const prepared = yield* prepare("websocket")
      const defaulted = yield* prepare()
      const disabled = yield* prepare("http")

      expect(prepared.options.webSocket).toEqual({ session: sessionID, idleTimeout: 30 * 60 * 1000 })
      expect(prepared.options.http).toBeUndefined()
      expect(defaulted.options.webSocket).toBeUndefined()
      expect(disabled.options.webSocket).toBeUndefined()
    }),
  )
})
