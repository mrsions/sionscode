import type { SessionInfo } from "@opencode/client/promise"
import { Menu } from "@opencode/ui/menu"
import { MenuScroll } from "@opencode/ui/menu-scroll"
import { displayName } from "@opencode/ui/project-avatar"
import { comparablePathKey } from "@opencode/util/path"
import { useQueryClient } from "@tanstack/solid-query"
import { createMemo, For, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { formatServerError } from "@/runtime/server/errors"
import type { ServerConnection } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"
import { useWebInteractions } from "@/settings/web-interactions"
import { showToast } from "@/shell/notifications/toast"
import { useDirectoryPicker } from "@/workspaces/selection/picker"

export function SessionMoveMenu(props: { server: ServerConnection.Key; session: SessionInfo | undefined }) {
  const language = useLanguage()
  const global = useGlobal()
  const enabled = useWebInteractions()
  const pick = useDirectoryPicker()
  const queries = useQueryClient()
  const ctx = () => global.serverCtx(props.server)

  const session = () => {
    const snapshot = props.session

    return snapshot && (ctx()?.data.session.get(snapshot.id) ?? snapshot)
  }

  const destinations = createMemo(() => {
    const server = ctx()
    const info = session()

    if (!server || !info) return []
    const current = server.projects.forSession(info)?.worktree ?? info.location.directory
    const seen = new Set([comparablePathKey(current)])

    return server.projects.unique().filter((project) => {
      if (project.id === "global" || !project.worktree) return false
      const key = comparablePathKey(project.worktree)

      if (seen.has(key)) return false
      seen.add(key)

      return true
    })
  })

  async function move(serverKey: ServerConnection.Key, sessionID: string, directory: string) {
    const server = global.serverCtx(serverKey)

    try {
      if (!server) throw new Error(language.t("common.requestFailed"))
      const sessions = server.data.session

      // Load index-only rows too: a deferred move arrives as a session.moved event on the loaded record.
      if (!sessions.get(sessionID)) await sessions.sync(sessionID)

      const atDestination = () => {
        const info = sessions.get(sessionID)

        return !!info && comparablePathKey(info.location.directory) === comparablePathKey(directory)
      }

      if (atDestination()) return
      await server.sdk.api.session.move({ sessionID, directory })

      if (!atDestination()) {
        sessions.invalidate(sessionID)
        await sessions.sync(sessionID).catch(() => undefined)
      }

      // Browsing to an unlisted folder can register a new project, including one nested inside a known project.
      await server.sync.project.refresh().catch(() => undefined)
      server.projects.touch(directory)

      for (const key of ["home-sessions", "project-sessions", "inbox-sessions", "inbox-archived-sessions"]) {
        void queries.invalidateQueries({ queryKey: [key, server.sdk.server] })
      }

      showToast({
        title: language.t(atDestination() ? "session.move.complete" : "session.move.requested"),
        description: directory,
      })
    } catch (error) {
      showToast({
        variant: "error",
        title: language.t("session.location.moveFailed"),
        description: formatServerError(error, language.t),
      })
    }
  }

  function browse(serverKey: ServerConnection.Key, sessionID: string) {
    const server = global.serverCtx(serverKey)

    if (!server) return
    pick({
      server: server.sdk.server,
      title: language.t("session.move.project"),
      onSelect: (result) => {
        const directory = Array.isArray(result) ? result[0] : result

        if (directory) void move(serverKey, sessionID, directory)
      },
    })
  }

  return (
    <Show when={enabled("sessionMove") && ctx() && session()}>
      {(info) => (
        <Menu.Sub gutter={4} overflowPadding={16} overlap>
          <Menu.SubTrigger>{language.t("session.move.project")}</Menu.SubTrigger>
          <Menu.Portal>
            <Menu.SubContent class="w-max max-w-[min(24rem,90vw)] !p-0">
              <MenuScroll class="max-h-[min(24rem,60dvh)]" viewportClass="p-0.5">
                <For each={destinations()}>
                  {(project) => (
                    <Menu.Item onSelect={() => void move(props.server, info().id, project.worktree)}>
                      <span class="max-w-[50%] shrink-0 truncate" dir="auto">
                        {displayName(project)}
                      </span>
                      <bdi class="min-w-0 truncate text-v2-text-text-muted" dir="ltr" title={project.worktree}>
                        {project.worktree}
                      </bdi>
                    </Menu.Item>
                  )}
                </For>
                <Show when={destinations().length > 0}>
                  <Menu.Separator />
                </Show>
                <Menu.Item onSelect={() => browse(props.server, info().id)}>
                  {language.t("session.location.choose")}…
                </Menu.Item>
              </MenuScroll>
            </Menu.SubContent>
          </Menu.Portal>
        </Menu.Sub>
      )}
    </Show>
  )
}
