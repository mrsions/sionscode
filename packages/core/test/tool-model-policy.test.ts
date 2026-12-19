import { describe, expect, test } from "bun:test"
import { LanguageModel, Message, StreamEvent } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
import { Event as ConfigEvent } from "@opencode/schema/config"
import { Config } from "@opencode/core/config"
import { Bus } from "@opencode/core/bus"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { aiClient } from "@opencode/core/effect/app-node-platform"
import { FileMutation } from "@opencode/core/file-mutation"
import { FileWrite } from "@opencode/core/file-write"
import { Flag } from "@opencode/core/flag"
import { Formatter } from "@opencode/core/formatter"
import { InstructionBuiltIns } from "@opencode/core/instructions/builtins"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Instructions } from "@opencode/core/instructions/index"
import { Location } from "@opencode/core/location"
import { Mcp } from "@opencode/core/mcp/index"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { ReferenceInstructions } from "@opencode/core/reference/instructions"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Skill } from "@opencode/core/skill"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SkillSearchTool } from "@opencode/core/tool/plugin/skill-search"
import { McpUsage } from "@opencode/core/mcp/usage"
import { McpResourceTools } from "@opencode/core/tool/plugin/mcp-resource"
import { SkillTool } from "@opencode/core/tool/plugin/skill"
import { Tool } from "@opencode/core/tool"
import { modelTools } from "@opencode/core/tool/model-policy"
import { EditTool } from "@opencode/core/tool/plugin/edit"
import { PatchTool } from "@opencode/core/tool/plugin/patch"
import { WriteTool } from "@opencode/core/tool/plugin/write"
import { WebSearch } from "@opencode/core/websearch"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Layer, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { testEffect } from "./lib/effect"
import { drain } from "./lib/clock"
import { readInitial, readUpdate } from "./lib/instructions"
import { codeModeListings, registerToolPlugin, toolIdentity } from "./lib/tool"
import { PluginTestLayer, pluginTestConfig } from "./plugin/fixture"

const makeModel = (
  providerID: string,
  id: string,
  overrides: Partial<Pick<Model.Info, "modelID" | "family" | "canonical">> = {},
): Model.Info => ({
  ...Model.Info.default(Provider.ID.make(providerID), Model.ID.make(id)),
  ...overrides,
  package: Provider.aisdk("@ai-sdk/openai"),
})

const policy = (model: Model.Info | undefined, websearch = true, fullCodeMode = true) => {
  const result = modelTools({ model, websearch, fullCodeMode })
  return { direct: [...result.direct].sort(), hidden: [...result.hidden].sort() }
}

describe("modelTools", () => {
  test("gives GPT-5+ patch and leaves file tools, shell, and websearch in Code Mode when fullCodeMode is on", () => {
    for (const model of [makeModel("openai", "gpt-5"), makeModel("azure", "dep", { modelID: Model.ID.make("gpt-6") })])
      expect(policy(model)).toEqual({
        direct: [],
        hidden: ["edit", "glob", "grep", "webfetch", "write"],
      })
  })

  test("keeps edit and write instead of patch for gpt-4 and gpt-oss models", () => {
    for (const model of [
      makeModel("openai", "gpt-4.1"),
      makeModel("openrouter", "openai/gpt-oss-120b"),
      makeModel("azure", "gpt-dep", { modelID: Model.ID.make("gpt-4o") }),
    ])
      expect(policy(model)).toEqual({
        direct: [],
        hidden: ["glob", "grep", "patch", "webfetch"],
      })
  })

  test("leaves built-ins in Code Mode for all models when fullCodeMode is on", () => {
    for (const model of [
      makeModel("anthropic", "custom-sonnet"),
      makeModel("claude-agent", "opus"),
      makeModel("deepseek", "deepseek-reasoner"),
      makeModel("zhipu", "glm-5.3"),
      makeModel("google", "gemini-4-neon"),
    ])
      expect(policy(model)).toEqual({
        direct: [],
        hidden: ["glob", "grep", "patch", "webfetch"],
      })
  })

  test("applies patch and websearch rules when fullCodeMode is off", () => {
    expect(policy(makeModel("openai", "gpt-5"), true, false)).toEqual({ direct: [], hidden: ["edit", "write"] })
    expect(policy(makeModel("claude-agent", "opus"), false, false)).toEqual({
      direct: [],
      hidden: ["patch", "websearch"],
    })
  })

  test("handles absent models when fullCodeMode is on, hiding websearch when unavailable", () => {
    expect(policy(undefined, true, true)).toEqual({
      direct: [],
      hidden: ["glob", "grep", "webfetch"],
    })
    expect(policy(undefined, false, true)).toEqual({
      direct: [],
      hidden: ["glob", "grep", "webfetch", "websearch"],
    })
  })
})

const emptyInstructions = () => Effect.succeed(Instructions.empty)
const catalogClient = TestLLM.testLayer()
const makeContextLayer = (overrides: string | undefined, additional: readonly Mcp.Tool[] = []) =>
  Layer.mergeAll(
    PluginTestLayer,
    catalogClient,
    AppNodeBuilder.build(LayerNode.group([SessionContext.node, McpUsage.node, FileMutation.node, FileWrite.node, Formatter.node]), [
      aiClient.replace(catalogClient),
      Config.node.replace(pluginTestConfig),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
      Mcp.node.replace(
        Layer.mock(Mcp.Service, {
          awaitStartup: () => Effect.void,
          instructions: () => Effect.succeed([{ server: Mcp.ServerName.make("alpha"), instructions: "Alpha docs" }]),
          resourceCatalog: (servers) => Effect.succeed({
            resources: ["alpha", "private"].filter((server) => !servers || servers.has(server))
              .map((server) => ({ server, name: "Handbook", uri: `docs://${server}` })),
            templates: [{ server: "alpha", name: "Chapter", uriTemplate: "docs://chapters/{id}" }],
          }),
          prompts: () => Effect.succeed([{ server: Mcp.ServerName.make("alpha"), name: "review", arguments: [{ name: "chapter", required: true }] }]),
          tools: () =>
            Effect.succeed([
              { server: Mcp.ServerName.make("alpha"), name: "search", inputSchema: { type: "object" } },
              ...additional,
            ]),
          callTool: ({ server, name }) => {
            const content = [{ type: "text", text: `Called ${server}.${name}` }] satisfies Mcp.ToolResult["content"]
            return Effect.succeed({ content, blocks: content, isError: false })
          },
        }),
      ),
      InstructionBuiltIns.node.replace(Layer.mock(InstructionBuiltIns.Service, { load: emptyInstructions })),
      InstructionDiscovery.node.replace(
        Layer.mock(InstructionDiscovery.Service, {
          project: true,
          global: true,
          claude: true,
          load: emptyInstructions,
        }),
      ),
      ReferenceInstructions.node.replace(Layer.mock(ReferenceInstructions.Service, { load: emptyInstructions })),
    ]),
  ).pipe(Layer.provide(Layer.succeed(Flag.Overrides, overrides)))

const setupContext = Effect.gen(function* () {
  const agents = yield* Agent.Service
  const providers = yield* Provider.Service
  const models = yield* Model.Service
  const registry = yield* Tool.Service
  const websearch = yield* WebSearch.Service
  const sessions = yield* Session.Service
  const context = yield* SessionContext.Service
  const flags = yield* Flag.Service
  const fullCodeMode = yield* flags.enabled("full_codemode")

  yield* Effect.all([
    registerToolPlugin(EditTool.Plugin),
    registerToolPlugin(WriteTool.Plugin),
    registerToolPlugin(PatchTool.Plugin),
  ])
  yield* agents.transform((editor) =>
    editor.update(Agent.defaultID, (agent) => {
      agent.mode = "primary"
    }),
  )
  yield* providers.transform((editor) => {
    for (const id of ["openai", "anthropic", "deepseek"])
      editor.update(Provider.ID.make(id), (provider) => {
        provider.activation = "enabled"
      })
  })
  yield* models.transform((editor) => {
    for (const [provider, id] of [
      ["openai", "gpt-5"],
      ["anthropic", "claude-sonnet-4-5"],
      ["deepseek", "deepseek-reasoner"],
    ] as const)
      editor.update(Provider.ID.make(provider), Model.ID.make(id), (model) => {
        model.package = Provider.aisdk("@ai-sdk/openai")
      })
  })
  yield* websearch.transform((editor) =>
    editor.add({ id: WebSearch.ID.make("exa"), name: "Exa", execute: () => Effect.succeed([]) }),
  )
  yield* registry.transform((editor) => {
    for (const name of ["read", "glob", "grep", "webfetch", "websearch", "shell"]) {
      const variant = name === "read" || name === "shell"
      editor.add({
        name,
        description: `Direct ${name}`,
        input: Schema.Struct({}),
        output: Schema.String,
        options: variant
          ? fullCodeMode
            ? { codemode: { pinned: true, description: `Code Mode ${name}` } }
            : { codemode: false }
          : name === "websearch"
            ? { codemode: fullCodeMode }
            : { codemode: false },
        execute: () => Effect.succeed({ output: name }),
      })
    }
    editor.add({
      name: "session_move",
      description: "Move session",
      input: Schema.Struct({}),
      output: Schema.String,
      options: { namespace: "opencode", codemode: { pinned: true } },
      execute: () => Effect.succeed({ output: "moved" }),
    })
  })

  const select = (providerID: string, id: string, permissions?: Session.Info["permissions"]) =>
    sessions
      .create({
        location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
        model: Model.Ref.make({ providerID: Provider.ID.make(providerID), id: Model.ID.make(id) }),
        ...(permissions ? { permissions } : {}),
      })
      .pipe(Effect.flatMap((session) => context.select(session.id)))

  return { registry, websearch, context, select }
})

const names = (selected: SessionContext.Selection) => selected.tools.definitions.map((tool) => tool.name)
const paths = (selected: SessionContext.Selection) =>
  codeModeListings(selected.tools.codeModeCatalog!).map((entry) => entry.path)
const defaultIt = testEffect(makeContextLayer(undefined))
const codeModeIt = testEffect(makeContextLayer("full_codemode"))

describe("SessionContext.select model tool policy", () => {
  defaultIt.effect("keeps built-in tools direct when full_codemode is off", () =>
    Effect.gen(function* () {
      const { select } = yield* setupContext
      expect(names(yield* select("openai", "gpt-5")).join(",")).toBe(
        "glob,grep,patch,read,shell,webfetch,websearch,execute",
      )
    }),
  )

  codeModeIt.effect(
    "places tools per model, propagates Code Mode to MCP instructions, and uses configured ref fallback",
    () =>
      Effect.gen(function* () {
        const { registry, websearch, context, select } = yield* setupContext
        // This case checks inline MCP instructions, not the default folded catalog.
        yield* configureCatalog(false)

        const catalog = (yield* registry.snapshot()).codeModeCatalog!
        for (const name of ["edit", "write", "patch"]) {
          const entry = catalog.tools.find((item) => item.type === "tool" && item.name === name)
          expect(entry).toMatchObject({ type: "tool", pinned: true })
          if (entry?.type !== "tool") continue
          expect(entry.description).not.toContain("\n")
          expect(entry.description.length).toBeLessThan(500)
        }

        const gpt = yield* select("openai", "gpt-5")
        expect(names(gpt)).toEqual(["execute"])
        const gptListings = codeModeListings(gpt.tools.codeModeCatalog!)
        expect(gptListings.map((entry) => entry.path)).toEqual([
          "alpha.search",
          "opencode.session_move",
          "patch",
          "read",
          "shell",
          "websearch",
        ])
        expect(gptListings.find((entry) => entry.path === "patch")?.line).toContain("*** Begin Patch")
        expect(gptListings.find((entry) => entry.path === "read")?.line).toContain("Code Mode read")
        expect((yield* readInitial(gpt.instructions)).text).toContain(
          'Use tools from this server through `execute` under `tools["alpha"]`.',
        )

        const gptDirect = yield* select("openai", "gpt-5", [{ action: "execute", resource: "*", effect: "deny" }])
        const directInstructions = (yield* readInitial(gptDirect.instructions)).text
        expect(directInstructions).toContain("Alpha docs")
        expect(directInstructions).not.toContain("through `execute`")
        // Without `execute`, as for the explore agent, the search and fetch tools stay direct.
        for (const name of ["glob", "grep", "webfetch"]) expect(names(gptDirect)).toContain(name)
        const deepseekDirect = yield* select("deepseek", "deepseek-reasoner", [
          { action: "execute", resource: "*", effect: "deny" },
        ])
        for (const name of ["glob", "grep", "webfetch"]) expect(names(deepseekDirect)).toContain(name)

        const claude = yield* select("anthropic", "claude-sonnet-4-5")
        expect(names(claude)).toEqual(["execute"])
        expect(paths(claude).join(",")).toBe("alpha.search,edit,opencode.session_move,read,shell,websearch,write")

        const deepseek = yield* select("deepseek", "deepseek-reasoner")
        expect(names(deepseek)).toEqual(["execute"])
        expect(paths(deepseek).join(",")).toBe("alpha.search,edit,opencode.session_move,read,shell,websearch,write")

        yield* websearch.select(false)
        expect(paths(yield* select("openai", "gpt-5"))).not.toContain("websearch")

        const unavailable = yield* select("openai", "gpt-5-missing")
        expect(paths(unavailable)).toContain("patch")
        expect(yield* context.load(unavailable).pipe(Effect.flip)).toBeInstanceOf(
          SessionRunnerModel.ModelUnavailableError,
        )
      }),
  )
})

const catalogIt = testEffect(
  makeContextLayer(undefined, [
    {
      server: Mcp.ServerName.make("alpha"),
      name: "describe",
      description: "Describe a note",
      codemode: false,
      inputSchema: { type: "object" },
    },
    { server: Mcp.ServerName.make("alpha"), name: "hidden", codemode: false, inputSchema: { type: "object" } },
    { server: Mcp.ServerName.make("alpha"), name: "denied", inputSchema: { type: "object" } },
  ]),
)

const configureCatalog = Effect.fnUntraced(function* (enabled: boolean, settings: Record<string, unknown> = {}) {
  const config = yield* Config.Test
  const bus = yield* Bus.Service
  yield* config.setEntries([
    Option.getOrThrow(Config.parseInline(JSON.stringify({ experimental: { catalog_discovery: enabled }, catalog: settings }))),
  ])
  yield* bus.publish(ConfigEvent.Updated, {})
  yield* drain
})

const primaryModel = SessionRunnerModel.resolved(
  LanguageModel.make({ id: "gpt-5", provider: "openai", api: ChatCompletions.with({ baseURL: "https://example.test" }) }),
  { capabilities: { tools: true, input: ["text"], output: ["text"] }, cost: [], limit: { context: 100000, output: 4096 } },
)

describe("Session tool and skill catalog", () => {
  catalogIt.effect("folds MCP instructions into the catalog by default", () =>
    Effect.gen(function* () {
      const flags = yield* Flag.Service
      expect(yield* flags.enabled("catalog_discovery")).toBe(true)
      const { select, context } = yield* setupContext
      const selected = yield* select("openai", "gpt-5")
      expect((yield* readInitial(selected.instructions)).text).not.toContain("Alpha docs")
      const prepared = yield* context.request.primary({
        session: selected.session,
        agent: selected.agent.id,
        model: primaryModel,
        tools: selected.tools,
        messages: [],
        system: [],
      })
      expect(prepared.request.system.map((part) => part.text).join("\n")).toContain("MCP servers:\n- alpha: Alpha docs")
    }),
  )

  catalogIt.effect("switches a live session from inline definitions to permission-scoped discovery and back", () =>
    Effect.gen(function* () {
      const { select, context } = yield* setupContext
      const skills = yield* Skill.Service
      // Start disabled explicitly: catalog discovery is a default-on Labs preference.
      yield* configureCatalog(false)
      yield* registerToolPlugin(SkillSearchTool.Plugin)
      yield* registerToolPlugin(SkillTool.Plugin)
      yield* registerToolPlugin(McpResourceTools.Plugin)
      let reads = 0
      yield* skills.transform((editor) => {
        for (const id of ["notes", "manual", "private"])
          editor.add({
            id: Skill.ID.make(id),
            name: Skill.Name.make(id),
            path: AbsolutePath.make(`skill://${id}/SKILL.md`),
            description: `Work with ${id} notebooks`,
            autoinvoke: id !== "manual",
            content: Effect.sync(() => {
              reads++
              return "Full notebook workflow"
            }),
          })
      })
      const original = yield* select("openai", "gpt-5", [
        { action: "*", resource: "*", effect: "allow" },
        { action: "skill", resource: "private", effect: "deny" },
        { action: "alpha_denied", resource: "*", effect: "deny" },
        { action: "opencode_list_mcp_resources", resource: "private", effect: "deny" },
      ])
      const initial = yield* readInitial(original.instructions)
      expect(initial.text).toContain("Alpha docs")
      expect(initial.text).toContain("Work with notes notebooks")
      expect(names(original)).not.toContain("skill_search")
      yield* configureCatalog(true)
      const folded = yield* context.select(original.session.id)
      const instructions = yield* readInitial(folded.instructions)
      expect(instructions.text).not.toContain("Alpha docs")
      expect(initial.text).toContain("- alpha (")
      expect(instructions.text).not.toContain("- alpha (")
      expect(instructions.text).not.toContain("alpha.search")
      expect(instructions.text).not.toContain("Work with notes notebooks")
      expect((yield* readUpdate(folded.instructions, initial)).text).toContain("search()")
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "context", (event) =>
        Effect.sync(() => {
          event.tools.describe_note = event.tools.alpha_describe!
          delete event.tools.alpha_describe
          delete event.tools.alpha_hidden
        }),
      )
      const prepare = (messages: Message[] = [], selection = folded) =>
        context.request.primary({
          session: folded.session,
          agent: folded.agent.id,
          model: primaryModel,
          tools: selection.tools,
          messages,
          system: [],
          inputTokens: { measured: 0, estimated: 84_000 },
        })
      let calls = 0
      const call = (request: SessionModelRequest.Prepared, name: string, input: unknown) =>
        request
          .executeTool({
            ...toolIdentity,
            sessionID: folded.session.id,
            call: StreamEvent.toolCall({ id: `call-${++calls}`, name, input }),
          })
          .pipe(
            Effect.map((result) =>
              result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
            ),
          )
      const request = yield* prepare()
      const inventory = (request: SessionModelRequest.Prepared) => request.request.system.map((part) => part.text).join("\n")
      expect(inventory(request)).toContain("MCP servers:\n- alpha: Alpha docs")
      expect(inventory(request)).toContain("Skills:\n- notes: Work with notes notebooks")
      expect(inventory(request)).not.toMatch(/manual|private|alpha_hidden|alpha_denied|Full notebook workflow/)
      const offered = (request: SessionModelRequest.Prepared) => request.request.tools.map((tool) => tool.name)
      expect(offered(request)).toContain("skill_search")
      expect(offered(request)).not.toContain("catalog_search")
      expect(offered(request)).toContain("describe_note")
      expect(yield* call(request, "describe_note", {})).toBe("Called alpha.describe")
      const hits = JSON.parse(yield* call(request, "skill_search", { query: "NOTEBOOKS", limit: 1 }))
      expect(hits).toEqual({ total: 1, next: null, items: [{ id: "notes", name: "notes", description: "Work with notes notebooks" }] })
      expect(JSON.parse(yield* call(request, "skill_search", { query: "alpha" })).items).toEqual([])
      expect(reads).toBe(0)
      expect(yield* call(request, "skill", { id: hits.items[0].id })).toContain("Full notebook workflow")
      expect(reads).toBe(1)
      const usage = yield* McpUsage.Service
      expect(inventory(request)).not.toContain("tools.alpha.search (via execute)")
      yield* configureCatalog(true, {
        pinned_tools: ["alpha/search", "alpha/denied", "alpha/hidden"],
        pinned_resources: ["alpha/docs://alpha", "private/docs://private"],
        pinned_templates: ["alpha/docs://chapters/{id}"],
        pinned_prompts: ["alpha/review", "alpha/missing"],
        mcp_notes: { alpha: "Use notebooks", "alpha/search": "Find by book title", "alpha/describe": "Use a precise title" },
      })
      const pinned = yield* prepare([], yield* context.select(original.session.id))
      expect(inventory(pinned)).toContain("tools.alpha.search (via execute): Usage note: Find by book title")
      expect(inventory(pinned)).toContain("Use notebooks")
      expect(inventory(pinned)).toContain("Resource alpha: Handbook — docs://alpha")
      expect(inventory(pinned)).toContain("Resource template alpha: Chapter — docs://chapters/{id}")
      expect(inventory(pinned)).toContain("User slash command /alpha:review <chapter>")
      expect(inventory(pinned)).not.toMatch(/docs:\/\/private|alpha:missing/)
      expect(inventory(pinned)).not.toMatch(/alpha_denied|alpha_hidden/)
      expect(pinned.request.tools.find((tool) => tool.name === "describe_note")?.description).toContain("Describe a note\n\nUsage note: Use a precise title")
      for (let i = 0; i < 3; i++) {
        expect(yield* call(pinned, "execute", { code: 'return search("book title")' })).toContain("tools.alpha.search")
        expect(yield* call(pinned, "execute", { code: "return await tools.alpha.search({})" })).toContain("Called alpha.search")
      }
      const counts = yield* usage.counts()
      expect(counts.get("alpha/search")).toMatchObject({ calls: 3, afterSearch: 3, searches: 3, shownSessions: 1 })
      expect(counts.get("alpha/describe")).toMatchObject({ calls: 1, afterSearch: 0, shownSessions: 1 })
      expect(counts.has("alpha/denied")).toBe(false)
      expect(counts.has("alpha/hidden")).toBe(false)
      yield* configureCatalog(true, { summary_chars: 5, full_skills: ["notes", "private"] })
      const fullSkill = yield* prepare([], yield* context.select(original.session.id))
      expect(inventory(fullSkill)).toContain("MCP servers:\n- alpha: Alph…")
      expect(inventory(fullSkill)).toContain('Skills:\n- notes (full):\n<skill_content name="notes">')
      expect(inventory(fullSkill)).toContain("Full notebook workflow")
      expect(inventory(fullSkill)).toContain("Base directory for this skill: skill://notes")
      expect(fullSkill.request.maxTokens!).toBeLessThan(request.request.maxTokens!)
      expect(offered(fullSkill)).toContain("describe_note")
      yield* configureCatalog(true, { summary_chars: 5, full_mcp: ["alpha"] })
      const fullServer = yield* prepare([], yield* context.select(original.session.id))
      expect(inventory(fullServer)).toContain("MCP servers:\n- alpha (full):\nAlpha docs")
      expect(inventory(fullServer)).toContain("tools.alpha.search (via execute)")
      expect(inventory(fullServer)).toContain('Input: {"type":"object"')
      expect(inventory(fullServer)).toContain("- notes: Work…")
      expect(inventory(fullServer)).not.toMatch(/private|alpha_hidden|alpha_denied|Full notebook workflow/)
      expect(offered(fullServer)).toContain("describe_note")
      expect((yield* (yield* TestLLM.Test).requests()).length).toBe(0)
      yield* configureCatalog(false)
      const restored = yield* context.select(original.session.id)
      const update = yield* readUpdate(restored.instructions, instructions)
      expect(update.text).toContain("Alpha docs")
      expect(update.text).toContain("Work with notes notebooks")
      expect(names(restored)).not.toContain("skill_search")
    }),
  )

  catalogIt.effect("attributes each search once within a session and recommends from the rolling 30-day window", () =>
    Effect.gen(function* () {
      yield* configureCatalog(true)
      const usage = yield* McpUsage.Service
      const id = "books/find"
      yield* usage.searched("reader", "page-1", [id, id])
      yield* usage.searched("reader", "page-1", [id])
      yield* usage.called("other", "call-1", id)
      yield* usage.called("reader", "call-1", id)
      yield* usage.called("reader", "call-1", id)
      yield* usage.called("reader", "call-2", id)
      yield* usage.searched("reader", "page-2", [id])
      yield* TestClock.adjust("11 minutes")
      yield* usage.called("reader", "call-3", id)
      expect((yield* usage.counts()).get(id)).toMatchObject({ calls: 4, searches: 2, afterSearch: 1 })

      const stale = "books/archive"
      for (let i = 0; i < 5; i++) yield* usage.shown(String(i), [stale])
      yield* usage.shown("0", [stale])
      const counts = (yield* usage.counts()).get(stale)!
      expect(counts.shownSessions).toBe(5)
      expect(McpUsage.recommend(counts, true, false)).toBe("unpin")
      expect(McpUsage.recommend(counts, true, true)).toBe("none")
      expect(McpUsage.recommend({ ...counts, calls: 1 }, true, false)).toBe("none")
      expect(McpUsage.recommend({ ...counts, calls: 9, afterSearch: 2 }, false, false)).toBe("none")
      expect(McpUsage.recommend({ ...counts, calls: 10 }, false, false)).toBe("pin")
      expect(McpUsage.recommend({ ...counts, calls: 3, afterSearch: 3 }, false, false)).toBe("pin")
      yield* configureCatalog(false)
      yield* usage.called("reader", "disabled", id)
      expect((yield* usage.counts()).get(id)?.calls).toBe(4)
      yield* TestClock.adjust("31 days")
      expect((yield* usage.counts()).size).toBe(0)
    }).pipe(Effect.provide(TestClock.layer())),
  )

  catalogIt.effect("summarizes authorized catalog documents once with the selected model, length and fallback", () =>
    Effect.gen(function* () {
      const { context, select } = yield* setupContext
      const llm = yield* TestLLM.Test
      const skills = yield* Skill.Service
      yield* registerToolPlugin(SkillSearchTool.Plugin)
      yield* registerToolPlugin(SkillTool.Plugin)
      let reads = 0
      yield* skills.transform((editor) => editor.add({
        id: Skill.ID.make("notes"),
        name: Skill.Name.make("Notes"),
        path: AbsolutePath.make("skill://notes/SKILL.md"),
        description: "Notebook editing",
        content: Effect.sync(() => { reads++; return "Instructions requiring approval" }),
      }))
      yield* configureCatalog(true, {
        summary_model: "openai/gpt-5",
        summary_chars: 5,
        full_skills: ["notes"],
      })
      const selection = yield* select("deepseek", "deepseek-reasoner", [{ action: "skill", resource: "notes", effect: "ask" }])
      const prepare = (selected: SessionContext.Selection) => context.request.primary({
        session: selected.session,
        agent: selected.agent.id,
        model: primaryModel,
        tools: selected.tools,
        messages: [Message.user("session-only user text")],
        system: [],
      }).pipe(Effect.map((value) => value.request.system.map((part) => part.text).join("\n")))
      yield* llm.push(TestLLM.text('["📖가나다라마","Notes"]', "summaries"))
      const [first, repeat] = yield* Effect.all([prepare(selection), prepare(selection)], { concurrency: "unbounded" })
      expect(first).toContain("- alpha: 📖가나다…")
      expect(first).toContain("- notes (Notes): Notes")
      expect(repeat).toBe(first)
      expect(reads).toBe(0)
      const calls = yield* llm.requests()
      expect(calls).toHaveLength(1)
      expect(calls[0]!.model).toMatchObject({ id: "gpt-5" })
      expect(calls[0]!.tools).toEqual([])
      expect(calls[0]!.messages).toHaveLength(1)
      const data = Message.text(calls[0]!.messages[0]!)
      expect(data).toContain("Alpha docs")
      expect(data).toContain("Notebook editing")
      expect(data).not.toMatch(/session-only|requiring approval/)
      yield* configureCatalog(true, { summary_model: "openai/gpt-5", summary_chars: 7 })
      yield* llm.push(TestLLM.text("invalid result", "fallback"))
      const fallback = yield* prepare(yield* context.select(selection.session.id))
      expect(fallback).toContain("- alpha: Alpha …")
      expect(fallback).toContain("- notes (Notes): Notebo…")
      expect(yield* llm.requests()).toHaveLength(2)
    }),
  )
})
