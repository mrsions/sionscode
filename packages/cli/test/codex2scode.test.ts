import { expect, spyOn, test } from "bun:test"
import { OpenCode } from "@opencode/client/promise"
import path from "node:path"
import { configure } from "../src/codex-relay/install"
import { selectModel, splitPrompt } from "../src/codex-relay/model"
import { handle } from "../src/codex-relay/relay"
import { threadStore } from "../src/codex-relay/state"
import { REPORT_INTERVAL } from "../src/codex-relay/watch"
import { tmpdir } from "./fixture/tmpdir"

test("Astra and Max are leading words; preserve the body and the incoming model otherwise", () => {
  const catalog = [
    { providerID: "openai", id: "sol", name: "Sol", variants: [], time: { released: 1 } },
    { providerID: "openai", id: "nova", name: "Nova Astra", variants: [], time: { released: 2 } },
    { providerID: "local", id: "max-2", name: "Max", variants: [{ id: "high" }], time: { released: 3 } },
  ]
  expect(splitPrompt("ASTRA: 첫째\n둘째")).toEqual({ alias: "astra", text: "첫째\n둘째" })
  expect(splitPrompt("Max 원문")).toEqual({ alias: "max", text: "원문" })
  for (const text of ["Maximum", "Astral 작업", "본문에서 Max로 바꿔 주세요"])
    expect(splitPrompt(text)).toEqual({ text })
  expect(() => splitPrompt("Max: ")).toThrow()
  expect(selectModel(catalog, "sol")).toEqual({ providerID: "openai", id: "sol" })
  expect(selectModel(catalog, "sol", "astra")).toEqual({ providerID: "openai", id: "nova" })
  expect(selectModel(catalog, "sol", "max")).toEqual({ providerID: "local", id: "max-2" })
  expect(selectModel(catalog, "sol", "astra", "local/max-2#high")).toEqual({
    providerID: "local",
    id: "max-2",
    variant: "high",
  })
  expect(() => selectModel(catalog, "missing")).toThrow()
  expect(() => selectModel(catalog.slice(0, 1), "sol", "max")).toThrow("CODEX2SCODE_MAX_MODEL")
})

test("install and uninstall preserve existing Codex hooks and do not set trust", async () => {
  await using home = await tmpdir()
  const file = Bun.file(path.join(home.path, "hooks.json"))
  const original = {
    hooks: { Stop: [{ matcher: ".*", hooks: [{ type: "command", command: "custom" }] }] },
    other: true,
  }
  await Bun.write(file, JSON.stringify(original))
  await configure(home.path, true)
  const installed = await file.json()
  expect(Object.keys(installed.hooks).sort()).toEqual(["Interrupt", "SessionEnd", "Stop", "UserPromptSubmit"])
  expect(installed.hooks.Stop).toHaveLength(2)
  expect(installed.hooks.Stop[1].hooks[0]).toEqual({ type: "command", command: "scode codex2scode hook", timeout: 360 })
  await configure(home.path, true)
  expect(await file.json()).toEqual(installed)
  await configure(home.path, false)
  expect(await file.json()).toEqual(original)
})

function fixture(directory: string) {
  const session_id = crypto.randomUUID()
  const base = { session_id, cwd: directory }
  const submitted: Array<{ id: string; text: string }> = []
  const queued: string[] = []
  const requests: string[] = []
  let session: { id: string } | undefined
  const state = { enabled: false, finished: false, failedBeforeDelivery: false }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url)
      const route = url.pathname
      requests.push(`${request.method} ${route}`)
      const ok = (data: unknown) => Response.json({ data })
      if (route === "/api/experimental/flag") return ok({ codex2scode: state.enabled })
      if (route === "/api/model")
        return ok([{ providerID: "openai", id: "test", name: "test", variants: [], time: { released: 0 } }])
      if (route === "/api/session") {
        session = await request.json()
        return ok(session)
      }
      if (route === "/api/session/active") return ok({})
      if (route.endsWith("/prompt")) {
        submitted.push(await request.json())
        return ok({ time: { created: Date.now() } })
      }
      if (route.endsWith("/wait")) return new Response(null, { status: 204 })
      if (route.endsWith("/message")) {
        const id = submitted.at(-1)!.id
        if (state.failedBeforeDelivery)
          return Response.json({
            data: [
              {
                type: "idle",
                time: { created: Date.now() },
                outcome: "failed",
                error: { message: "model unavailable" },
              },
            ],
            cursor: {},
          })
        const assistant = {
          type: "assistant",
          model: { providerID: "openai", id: "test" },
          content: state.finished
            ? [{ type: "text", text: "final answer" }]
            : [{ type: "tool", name: "read", time: { created: 1 } }],
        }
        const data = [
          ...(state.finished ? [{ type: "idle", outcome: "succeeded" }] : []),
          assistant,
          { type: "user", id },
          { type: "idle", outcome: "succeeded" },
          { type: "assistant", content: [{ type: "text", text: "previous answer" }] },
        ]
        return Response.json({ data, cursor: {} })
      }
      if (route.endsWith("/stop-tree")) return new Response(null, { status: 204 })
      if (route.endsWith("/inbox")) return ok(state.failedBeforeDelivery ? submitted.slice(-1) : [])
      if (route.includes("/inbox/") && request.method === "DELETE") return new Response(null, { status: 204 })
      if (route === "/api/experimental/job") return ok([])
      if (route.startsWith("/api/session/")) {
        if (session && route.endsWith(`/${session.id}`)) return ok(session)
        return Response.json(
          { _tag: "SessionNotFoundError", sessionID: route.split("/").at(-1), message: "missing" },
          { status: 404 },
        )
      }
      return new Response(null, { status: 404 })
    },
  })
  const client = OpenCode.make({ baseUrl: server.url.href })
  const services: Parameters<typeof handle>[1] = {
    directory,
    connect: async () => client,
    models: async () => (await client.model.list({ types: ["chat"] })).data,
    queue: async (_thread, message) => {
      queued.push(message)
    },
  }
  return {
    state,
    requests,
    queued,
    submitted,
    store: threadStore(directory, session_id),
    submit: (turn_id: string, prompt: string) =>
      handle({ ...base, hook_event_name: "UserPromptSubmit", turn_id, model: "test", prompt }, services),
    stop: (turn_id: string) => handle({ ...base, hook_event_name: "Stop", turn_id }, services),
    interrupt: (turn_id: string) => handle({ ...base, hook_event_name: "Interrupt", turn_id }, services),
    end: () => handle({ ...base, hook_event_name: "SessionEnd" }, services),
    [Symbol.dispose]: () => server.stop(true),
  }
}

test("one scode session per thread; every five minutes until the matching prompt finishes", async () => {
  await using folder = await tmpdir()
  using relay = fixture(folder.path)
  expect(await relay.submit("off", "original")).toEqual({})
  expect(relay.queued).toBeEmpty()
  relay.state.enabled = true
  expect(await relay.submit("one", "original")).toMatchObject({ decision: "block" })
  expect(relay.submitted).toBeEmpty()
  expect(relay.queued[0]).not.toContain("original")
  await relay.submit("wait", relay.queued[0])
  await relay.submit("wait", relay.queued[0])
  expect(relay.submitted.map((m) => m.text)).toEqual(["original"])
  const before = (await relay.store.read())!
  expect(relay.queued[0]).toContain(before.sessionID)
  for (const tick of [1, 2]) {
    using now = spyOn(Date, "now").mockReturnValue(before.run!.started + tick * REPORT_INTERVAL)
    expect(await relay.stop("wait")).toMatchObject({
      decision: "block",
      reason: expect.stringContaining(`${tick * 5}분 경과: 도구 실행 중: read`),
    })
    expect((await relay.store.read())?.run?.nextReport).toBe(now() + REPORT_INTERVAL)
  }
  relay.state.finished = true
  const complete = await relay.stop("wait")
  expect(complete).toMatchObject({ decision: "block", reason: expect.stringContaining("처리 완료\nfinal answer") })
  expect(JSON.stringify(complete)).not.toContain("previous answer")
  expect(await relay.stop("wait")).toEqual({})
  await relay.submit("two", "follow-up")
  expect(relay.queued[1]).toContain(before.sessionID)
  await relay.submit("wait-two", relay.queued[1])
  expect(relay.requests.filter((route) => route === "POST /api/session")).toHaveLength(1)
  await relay.interrupt("wait")
  expect((await relay.store.read())?.run?.waitTurn).toBe("wait-two")
  await relay.interrupt("wait-two")
  expect(relay.requests).toContain(`POST /api/experimental/session/${before.sessionID}/stop-tree`)
  expect((await relay.store.read())?.run).toBeUndefined()
})

test("interrupt before replacement admission makes a late queued wait harmless", async () => {
  await using folder = await tmpdir()
  using relay = fixture(folder.path)
  relay.state.enabled = true
  await relay.submit("one", "work")
  await relay.interrupt("one")
  expect(await relay.submit("late", relay.queued[0])).toMatchObject({ decision: "block" })
  expect(relay.submitted).toBeEmpty()
  expect(relay.requests).not.toContain("POST /api/session")
})

test("failure before delivery cancels the inbox row and reports the error; closing a later wait stops its session", async () => {
  await using folder = await tmpdir()
  using relay = fixture(folder.path)
  relay.state.enabled = true
  await relay.submit("first", "work")
  await relay.submit("wait", relay.queued[0])
  const thread = (await relay.store.read())!
  relay.state.failedBeforeDelivery = true
  expect(await relay.stop("wait")).toMatchObject({
    decision: "block",
    reason: expect.stringContaining("처리 실패\nmodel unavailable"),
  })
  expect(relay.requests).toContain(`DELETE /api/session/${thread.sessionID}/inbox/${thread.run!.messageID}`)
  expect(await relay.stop("wait")).toEqual({})
  relay.state.failedBeforeDelivery = false
  await relay.submit("second", "follow-up")
  await relay.submit("wait-two", relay.queued[1])
  await relay.end()
  expect(relay.requests).toContain(`POST /api/experimental/session/${thread.sessionID}/stop-tree`)
  expect((await relay.store.read())?.run).toBeUndefined()
})
