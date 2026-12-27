import { expect } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { CodexRelayTool } from "@opencode/core/tool/plugin/codex-relay"
import { Document, Event, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Model } from "@opencode/schema/model"
import { Effect } from "effect"
import { drain } from "./lib/clock"
import { testEffect } from "./lib/effect"
import { executeTool, toolIdentity } from "./lib/tool"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(PluginTestLayer)

it.effect("an enabled Codex relay can switch its own session model via the agent tool", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const providers = yield* Provider.Service
    const plugins = yield* Plugin.Service
    const location = yield* Location.Service
    const config = yield* Config.Test
    const bus = yield* Bus.Service
    const tools = yield* Tool.Service
    const host = yield* PluginHost.make(plugins, "test")
    yield* CodexRelayTool.Plugin.effect(host)
    const ids = () => tools.list().pipe(Effect.map((entries) => entries.map((tool) => tool.id)))
    expect(yield* ids()).not.toContain("opencode_session_switch_model")
    yield* config.setEntries([
      new Document({
        type: "document",
        info: new Info({ experimental: new ConfigExperimental.Info({ codex2scode: true }) }),
      }),
    ])
    yield* bus.publish(Event.Updated, {})
    yield* drain
    expect(yield* ids()).toContain("opencode_session_switch_model")

    yield* providers.transform((editor) => {
      editor.models.update(Provider.ID.make("test"), Model.ID.make("target"), (model) => {
        model.name = "Target"
      })
    })
    const ref = Location.Ref.make({ directory: location.directory })
    const linked = yield* sessions.create({ location: ref, metadata: { codex2scode: "thread" } })
    const ordinary = yield* sessions.create({ location: ref })
    const switchTo = (sessionID: Session.ID, model: string) =>
      executeTool(tools, {
        ...toolIdentity,
        sessionID,
        call: {
          type: "tool-call",
          name: "execute",
          id: "switch",
          input: {
            code: `return await tools.opencode.session.switch_model(${JSON.stringify({ model })})`,
          },
        },
      })
    const target = Model.Ref.parse("test/target#default")
    yield* switchTo(ordinary.id, "test/target")
    expect((yield* sessions.get(ordinary.id)).model).not.toEqual(target)
    const result = yield* switchTo(linked.id, "test/target")
    expect(result.status).toBe("completed")
    expect((yield* sessions.get(linked.id)).model).toEqual(target)
    yield* switchTo(linked.id, "test/no-such-model")
    expect((yield* sessions.get(linked.id)).model).toEqual(target)
    yield* config.setEntries([])
    yield* bus.publish(Event.Updated, {})
    yield* drain
    expect(yield* ids()).not.toContain("opencode_session_switch_model")
  }).pipe(Effect.provideService(Flag.Overrides, undefined)),
)
