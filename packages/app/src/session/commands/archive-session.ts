import type { SessionInfo } from "@opencode/client/promise"
import { useQueryClient, type QueryClient } from "@tanstack/solid-query"
import { useLanguage } from "@/runtime/i18n/language"
import { formatServerError } from "@/runtime/server/errors"
import { ServerConnection } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"
import { showToast } from "@/shell/notifications/toast"
import { moveCachedInboxSession } from "@/shell/titlebar/inbox-archive"
import { notifySessionTabsRemoved } from "@/shell/titlebar/session-events"

export function sessionArchiveAction(session: SessionInfo | undefined) {
  if (!session || session.parentID) return

  return session.time.archived === undefined ? "archive" : "unarchive"
}

export async function updateSessionArchive(input: {
  queryClient: QueryClient
  conn: ServerConnection.Any
  session: SessionInfo
  archived: boolean
  projectDirectory: string
  update: (change: { sessionID: string; archived: boolean }) => Promise<void>
}) {
  const { queryClient, conn, session, archived } = input

  if (sessionArchiveAction(session) !== (archived ? "archive" : "unarchive")) return false

  await input.update({ sessionID: session.id, archived })

  const cached = queryClient.getQueryData<SessionInfo[]>(["inbox-archived-sessions", conn])
  moveCachedInboxSession(
    queryClient,
    conn,
    session.id,
    archived ? (cached?.find((item) => item.id === session.id)?.time.archived ?? Date.now()) : undefined,
    session,
  )

  if (archived) {
    queryClient.setQueryData<SessionInfo[]>(["home-sessions", conn], (rows) =>
      rows?.filter((row) => row.id !== session.id),
    )
    notifySessionTabsRemoved({
      server: ServerConnection.key(conn),
      directory: session.location.directory,
      archivedProjectDirectory: input.projectDirectory,
      sessionIDs: [session.id],
    })
  }

  for (const key of ["home-sessions", "inbox-sessions", "inbox-archived-sessions"]) {
    void queryClient.invalidateQueries({ queryKey: [key, conn], exact: true })
  }

  void queryClient.invalidateQueries({ queryKey: ["project-sessions", conn] })

  return true
}

export function createSessionArchiver() {
  const global = useGlobal()
  const language = useLanguage()
  const queryClient = useQueryClient()

  return async (server: ServerConnection.Key, session: SessionInfo, archived: boolean) => {
    const ctx = global.serverCtx(server)
    const conn = global.servers.list().find((entry) => ServerConnection.key(entry) === server)

    try {
      if (!ctx || !conn) throw new Error(language.t("common.requestFailed"))

      return await updateSessionArchive({
        queryClient,
        conn,
        session,
        archived,
        projectDirectory: ctx.projects.forSession(session)?.worktree ?? session.location.directory,
        update: (change) => ctx.sdk.api.session.update(change),
      })
    } catch (cause) {
      showToast({ title: formatServerError(cause, language.t, language.t("common.requestFailed")) })

      return false
    }
  }
}
