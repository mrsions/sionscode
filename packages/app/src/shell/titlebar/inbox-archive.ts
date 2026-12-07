import type { QueryClient } from "@tanstack/solid-query"
import type { ServerConnection } from "@/runtime/server/registry"
import type { SessionInfo } from "@opencode/client/promise"
import { rawTime } from "@/runtime/server/data"

type Cache = SessionInfo[] | undefined

/**
 * Move a root session between the inbox's cached active and archived indexes so it changes section before either
 * query refetches. Leaves subagents untouched and preserves the raw server `time.updated` rather than a send bump.
 */
export function moveInboxSession(input: {
  active: Cache
  archived: Cache
  sessionID: string
  archivedAt: number | undefined
  known?: SessionInfo
}) {
  const session =
    input.active?.find((item) => item.id === input.sessionID) ??
    input.archived?.find((item) => item.id === input.sessionID) ??
    input.known

  if (!session) return { active: input.active, archived: input.archived, found: false }

  if (session.parentID) return { active: input.active, archived: input.archived, found: true }

  const active = input.active?.filter((item) => item.id !== input.sessionID)
  const archived = input.archived?.filter((item) => item.id !== input.sessionID)

  // The cached index goes back through `apply`, so it keeps the server time rather than a send bump.
  const next: SessionInfo = {
    ...session,
    time: { ...session.time, updated: rawTime(session), archived: input.archivedAt },
  }

  if (input.archivedAt === undefined) {
    return { active: active && [next, ...active], archived, found: true }
  }

  return { active, archived: archived && [next, ...archived], found: true }
}

export function moveCachedInboxSession(
  queryClient: QueryClient,
  conn: ServerConnection.Any,
  sessionID: string,
  archivedAt: number | undefined,
  known?: SessionInfo,
) {
  const active = queryClient.getQueryData<SessionInfo[]>(["inbox-sessions", conn])
  const archived = queryClient.getQueryData<SessionInfo[]>(["inbox-archived-sessions", conn])
  const result = moveInboxSession({ active, archived, sessionID, archivedAt, known })

  if (result.active !== active) queryClient.setQueryData<SessionInfo[]>(["inbox-sessions", conn], result.active)

  if (result.archived !== archived)
    queryClient.setQueryData<SessionInfo[]>(["inbox-archived-sessions", conn], result.archived)

  return result.found
}
