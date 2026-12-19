import type { SessionInfo } from "@opencode/client/promise"
import { Menu } from "@opencode/ui/menu"
import { Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useNativePaths } from "@/runtime/platform/native-paths"
import type { ServerConnection } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"
import { useWebInteractions } from "@/settings/web-interactions"
import { errorMessage } from "@/shell/layout/helpers"
import { showToast } from "@/shell/notifications/toast"

export function SessionFolderMenuItem(props: { server: ServerConnection.Key; session: SessionInfo | undefined }) {
  const language = useLanguage()
  const enabled = useWebInteractions()
  const native = useNativePaths()
  const global = useGlobal()
  const paths = () => native.forServer(props.server)

  const directory = () => {
    const session = props.session

    if (!enabled("sessionFolder") || !session) return
    const path = (global.serverCtx(props.server)?.data.session.get(session.id) ?? session).location.directory

    return path && paths().available(path) ? path : undefined
  }

  function openFolder(path: string) {
    void paths()
      .open(path)
      .catch((cause: unknown) =>
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: errorMessage(cause, language.t("common.requestFailed")),
        }),
      )
  }

  return (
    <Show when={directory()}>
      {(path) => (
        <Menu.Item onSelect={() => openFolder(path())}>{language.t("project.settings.folder.open")}</Menu.Item>
      )}
    </Show>
  )
}
