import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { DateTime, Effect, Layer, Schema } from "effect"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { ActionMemory } from "@opencode/core/plugin/action-memory"
import { PluginHost } from "@opencode/core/plugin/host"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionSearch } from "@opencode/core/session/search"
import { SessionSearchIndex } from "@opencode/core/session/search-index"
import { SessionActionTable, SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { Tool } from "@opencode/core/tool"
import { SessionSearchTools } from "@opencode/core/tool/plugin/session-search"
import { Document, Event, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { testEffect } from "./lib/effect"
import { drain } from "./lib/clock"
import { permissionService } from "./lib/permission"
import { codeModeListings, executeTool, toolIdentity } from "./lib/tool"
import { makePluginTestLayer } from "./plugin/fixture"

const callerSession = Session.ID.make("ses_caller")
const targetSession = Session.ID.make("ses_target")
const targetMessage = SessionMessage.ID.make("msg_target")
const encode = Schema.encodeSync(SessionMessage.Info)

const documents = (on?: boolean) =>
  on === undefined
    ? []
    : [
        new Document({
          type: "document",
          info: new Info({ experimental: new ConfigExperimental.Info({ sqlite_fts: on }) }),
        }),
      ]

const it = testEffect(SessionSearch.layer.pipe(Layer.provideMerge(makePluginTestLayer())))

const paths = (registry: Tool.Interface) =>
  registry
    .snapshot()
    .pipe(
      Effect.map((snapshot) =>
        snapshot.codeModeCatalog ? codeModeListings(snapshot.codeModeCatalog).map((tool) => tool.path) : [],
      ),
    )

const runCode = (registry: Tool.Interface, code: string) =>
  executeTool(registry, {
    sessionID: callerSession,
    ...toolIdentity,
    call: { type: "tool-call", id: `call-${code.length}`, name: "execute", input: { code } },
  })

describe("ActionMemory", () => {
  it.effect(
    "enables project search on demand, scopes original pages and checks the invoking session's permissions",
    () =>
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        const config = yield* Config.Test
        const bus = yield* Bus.Service
        const tools = yield* Tool.Service
        const plugins = yield* Plugin.Service
        const toggle = (action_memory: boolean) =>
          Effect.gen(function* () {
            yield* config.setEntries([
              new Document({
                type: "document",
                info: new Info({ experimental: new ConfigExperimental.Info({ action_memory, sqlite_fts: false }) }),
              }),
            ])
            yield* bus.publish(Event.Updated, {})
            yield* drain
          })
        yield* toggle(false)
        const requests: string[][] = []
        const policy = permissionService({
          assert: (request) => {
            requests.push([request.action, request.sessionID, ...request.resources])
            return Effect.void
          },
        })
        yield* ActionMemory.Plugin.effect(yield* PluginHost.make(plugins, "test")).pipe(
          Effect.provideService(Permission.Service, policy),
        )
        expect(yield* paths(tools)).not.toContain("search_actions")
        yield* toggle(true)
        expect(yield* paths(tools)).toEqual(expect.arrayContaining(["search_actions", "recall_action"]))

        const project = Project.ID.make("prj_actions")
        const other = Project.ID.make("prj_unrelated")
        yield* db
          .insert(ProjectTable)
          .values(
            [project, other, Project.ID.global].map((id) => ({
              id,
              worktree: AbsolutePath.make("/project"),
              sandboxes: [],
            })),
          )
          .onConflictDoNothing()
          .run()
        yield* db
          .insert(SessionTable)
          .values(
            [callerSession, targetSession].map((id) => ({
              id,
              project_id: project,
              slug: id,
              directory: id === callerSession ? "/other-worktree" : "/project",
              version: "test",
            })),
          )
          .run()
        const {
          id: _,
          type,
          ...data
        } = encode(
          SessionMessage.User.make({
            id: targetMessage,
            type: "user",
            text: "original movement details",
            time: { created: DateTime.makeUnsafe(1_700_000_000_000) },
          }),
        )
        yield* db
          .insert(SessionMessageTable)
          .values({
            id: targetMessage,
            type,
            data,
            session_id: targetSession,
            seq: 1,
            time_created: 1_700_000_000_000,
            time_updated: 1_700_000_000_000,
          })
          .run()
        yield* db
          .insert(SessionActionTable)
          .values({
            session_id: targetSession,
            message_id: targetMessage,
            goal_id: targetMessage,
            seq: 1,
            target: "PlayerMove.cs",
            terms: "playermove",
            evidence: [{ tool: "edit", status: "completed" }],
          })
          .run()
        const search = (since = "2023-11-14") =>
          runCode(tools, `return await tools.search_actions({query:"PlayerMove", since:"${since}"})`)
        const recall = () =>
          runCode(tools, `return await tools.recall_action({sessionID:"ses_target",messageID:"msg_target"})`)
        const payload = (result: Effect.Success<ReturnType<typeof runCode>>) => {
          expect(result.status).toBe("completed")
          const part = result.content?.[0]
          return JSON.parse(part?.type === "text" ? part.text : "")
        }
        expect(payload(yield* search()).actions).toMatchObject([
          { sessionID: targetSession, steps: [{ messageID: targetMessage }] },
        ])
        expect(payload(yield* recall()).messages).toMatchObject([
          { messageID: targetMessage, text: "original movement details" },
        ])
        expect(requests).toEqual([
          ["search_actions", callerSession, callerSession],
          ["recall_action", callerSession, targetSession],
        ])
        expect(payload(yield* search("2023-11-15")).actions).toEqual([])
        yield* db.update(SessionTable).set({ project_id: other }).where(eq(SessionTable.id, callerSession)).run()
        expect(payload(yield* search()).actions).toEqual([])
        expect((yield* recall()).content).toMatchObject([
          { text: expect.stringContaining("Session not found: ses_target") },
        ])
        yield* db.update(SessionTable).set({ project_id: Project.ID.global }).run()
        expect(payload(yield* search()).actions).toEqual([])
        expect((yield* recall()).content).toMatchObject([
          { text: expect.stringContaining("Session not found: ses_target") },
        ])
        yield* db.update(SessionTable).set({ directory: "/project" }).where(eq(SessionTable.id, callerSession)).run()
        expect(payload(yield* search()).actions).toHaveLength(1)
        yield* db
          .update(SessionTable)
          .set({ revert: { messageID: targetMessage, files: [] } })
          .where(eq(SessionTable.id, targetSession))
          .run()
        expect((yield* recall()).content).toMatchObject([
          { text: expect.stringContaining("Message msg_target not found") },
        ])
        yield* toggle(false)
        expect(yield* paths(tools)).not.toContain("recall_action")
        expect(yield* paths(tools)).not.toContain("search_actions")
      }),
  )
})

describe("SessionSearchTools", () => {
  it.live(
    "registers session_search and session_read only when sqlite_fts is enabled, and reloads on config.updated",
    () =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const config = yield* Config.Test
        const plugins = yield* Plugin.Service
        const tools = yield* Tool.Service
        yield* config.setEntries(documents(false))
        yield* bus.publish(Event.Updated, {})
        yield* Effect.yieldNow
        yield* SessionSearchTools.Plugin.effect(yield* PluginHost.make(plugins, "test"))

        expect(yield* paths(tools)).not.toContain("opencode.session.search")
        expect(yield* paths(tools)).not.toContain("opencode.session.read")

        yield* config.setEntries(documents(true))
        yield* bus.publish(Event.Updated, {})
        const deadline = Date.now() + 5_000
        while (!(yield* paths(tools)).includes("opencode.session.search") && Date.now() < deadline) {
          yield* Effect.sleep("5 millis")
        }

        expect(yield* paths(tools)).toContain("opencode.session.search")
        expect(yield* paths(tools)).toContain("opencode.session.read")

        const listed = yield* tools.list()
        const searchTool = listed.find((def) => def.name === "search")
        const readTool = listed.find((def) => def.name === "read")
        expect(searchTool?.options?.namespace).toBe("opencode.session")
        expect(searchTool?.options?.codemode).toEqual({ idempotent: true })
        expect(readTool?.options?.namespace).toBe("opencode.session")
        expect(readTool?.options?.codemode).toEqual({ idempotent: true })
      }),
  )

  it.effect("executes session_search and session_read through Code Mode", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const config = yield* Config.Test
      const plugins = yield* Plugin.Service
      const tools = yield* Tool.Service
      const location = yield* Location.Service

      const elsewhere = Project.ID.make("prj_elsewhere")
      yield* db
        .insert(ProjectTable)
        .values([
          { id: location.project.id, worktree: AbsolutePath.make(location.directory), sandboxes: [] },
          { id: elsewhere, worktree: AbsolutePath.make("/elsewhere"), sandboxes: [] },
        ])
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: Session.ID.make("ses_elsewhere"),
          project_id: elsewhere,
          slug: "elsewhere",
          directory: "/elsewhere",
          title: "Walrus elsewhere",
          version: "test",
          time_created: 1_700_000_000_000,
          time_updated: 1_700_000_000_000,
        })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: targetSession,
          project_id: location.project.id,
          slug: "target",
          directory: "/project",
          title: "Walrus notes",
          version: "test",
          time_created: 1_700_000_000_000,
          time_updated: 1_700_000_000_000,
        })
        .run()
        .pipe(Effect.orDie)
      const message = SessionMessage.User.make({
        id: targetMessage,
        type: "user",
        text: "We decided on compact walrus layout",
        time: { created: DateTime.makeUnsafe(1_700_000_000_000) },
      })
      const { id: _, type, ...data } = encode(message)
      yield* db
        .insert(SessionMessageTable)
        .values({
          id: targetMessage,
          session_id: targetSession,
          type,
          seq: 1,
          time_created: 1_700_000_000_000,
          time_updated: 1_700_000_000_000,
          data,
        })
        .run()
        .pipe(Effect.orDie)
      yield* SessionSearchIndex.ensure(db)
      while (!(yield* SessionSearchIndex.buildChunk(db)).done) {}

      yield* config.setEntries(documents(true))
      const bus = yield* Bus.Service
      yield* bus.publish(Event.Updated, {})
      yield* drain
      yield* SessionSearchTools.Plugin.effect(yield* PluginHost.make(plugins, "test"))

      // Defaults to the caller's project; scope: "all" widens it.
      const searched = yield* runCode(tools, `return await tools.opencode.session.search({ query: "walrus" })`)
      expect(searched.status).toBe("completed")
      const scoped = JSON.parse(searched.content?.[0]?.type === "text" ? searched.content[0].text : "")
      expect(scoped.results.map((r: { sessionID: string }) => r.sessionID)).toEqual([targetSession])
      const everywhere = yield* runCode(
        tools,
        `return await tools.opencode.session.search({ query: "walrus", scope: "all" })`,
      )
      const all = JSON.parse(everywhere.content?.[0]?.type === "text" ? everywhere.content[0].text : "")
      expect(all.results.map((r: { sessionID: string }) => r.sessionID).toSorted()).toEqual(
        ["ses_elsewhere", targetSession].toSorted(),
      )

      const read = yield* runCode(
        tools,
        `return await tools.opencode.session.read({ sessionID: ${JSON.stringify(targetSession)}, messageID: ${JSON.stringify(targetMessage)} })`,
      )
      expect(read.status).toBe("completed")
      expect(JSON.parse(read.content?.[0]?.type === "text" ? read.content[0].text : "")).toMatchObject({
        session: { sessionID: targetSession },
        messages: [{ messageID: targetMessage, text: "We decided on compact walrus layout" }],
      })
    }),
  )
})
