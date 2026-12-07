import { useLanguage } from "@/runtime/i18n/language"
import { useNativePaths } from "@/runtime/platform/native-paths"
import { ServerConnection } from "@/runtime/server/registry"
import { errorMessage } from "@/shell/layout/helpers"
import type { LocalProject } from "@/shell/state/layout"
import { showToast } from "@/shell/notifications/toast"

export function useRevealProject() {
  const language = useLanguage()
  const nativePaths = useNativePaths()

  const available = (conn: ServerConnection.Any, directory: string) =>
    nativePaths.forServer(ServerConnection.key(conn)).available(directory)

  return {
    available,
    reveal(conn: ServerConnection.Any, project: LocalProject) {
      if (!available(conn, project.worktree)) return
      void nativePaths
        .forServer(ServerConnection.key(conn))
        .open(project.worktree)
        .catch((cause: unknown) =>
          showToast({
            title: language.t("common.requestFailed"),
            description: errorMessage(cause, language.t("common.requestFailed")),
          }),
        )
    },
  }
}
