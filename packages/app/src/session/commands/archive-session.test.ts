import { expect, test } from "bun:test"
import type { SessionInfo } from "@opencode/client/promise"
import { QueryClient } from "@tanstack/solid-query"
import { ServerConnection } from "@/runtime/server/registry"
import { SESSION_TABS_REMOVED_EVENT, readSessionTabsRemovedDetail } from "@/shell/titlebar/session-events"
import { sessionArchiveAction, updateSessionArchive } from "./archive-session"

const conn: ServerConnection.Http = { type: "http", http: { url: "http://remote" } }

const session: SessionInfo = {
  id: "ses_1",
  title: "Session",
  location: { directory: "/workspace" },
  projectID: "project",
  time: { created: 1, updated: 2 },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
}

test("archive and restore move the row between indexes and only archive closes the tab", async () => {
  const queryClient = new QueryClient()
  const home = ["home-sessions", conn]
  const active = ["inbox-sessions", conn]
  const archived = ["inbox-archived-sessions", conn]
  queryClient.setQueryData(home, [session])
  queryClient.setQueryData(active, [session])
  queryClient.setQueryData(archived, [])
  const removed: ReturnType<typeof readSessionTabsRemovedDetail>[] = []
  const listener = (event: Event) => removed.push(readSessionTabsRemovedDetail(event))
  window.addEventListener(SESSION_TABS_REMOVED_EVENT, listener)

  try {
    await updateSessionArchive({
      queryClient,
      projectDirectory: "/project",
      conn,
      session,
      archived: true,
      update: async (change) => {
        expect(change).toEqual({ sessionID: session.id, archived: true })
      },
    })
    expect(queryClient.getQueryData(home)).toEqual([])
    expect(queryClient.getQueryData(active)).toEqual([])
    const stored = queryClient.getQueryData<SessionInfo[]>(archived)![0]
    expect(stored.id).toBe(session.id)
    await updateSessionArchive({
      queryClient,
      projectDirectory: "/project",
      conn,
      session: stored,
      archived: false,
      update: async (change) => {
        expect(change).toEqual({ sessionID: session.id, archived: false })
      },
    })
    expect(queryClient.getQueryData(active)).toEqual([session])
    expect(queryClient.getQueryData(archived)).toEqual([])
    expect(removed).toEqual([
      {
        server: ServerConnection.key(conn),
        directory: "/workspace",
        archivedProjectDirectory: "/project",
        sessionIDs: [session.id],
      },
    ])
  } finally {
    window.removeEventListener(SESSION_TABS_REMOVED_EVENT, listener)
  }
})

test("a failed archive leaves the row available", async () => {
  const queryClient = new QueryClient()
  queryClient.setQueryData(["home-sessions", conn], [session])
  await expect(
    updateSessionArchive({
      queryClient,
      projectDirectory: "/project",
      conn,
      session,
      archived: true,
      update: async () => {
        throw new Error("offline")
      },
    }),
  ).rejects.toThrow("offline")
  expect(queryClient.getQueryData(["home-sessions", conn])).toEqual([session])
})

test("a draft or child has no archive action", () => {
  expect(sessionArchiveAction(undefined)).toBeUndefined()
  expect(sessionArchiveAction({ ...session, parentID: "parent" })).toBeUndefined()
})
