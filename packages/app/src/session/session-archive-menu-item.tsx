import type { SessionInfo } from "@opencode/client/promise"
import { Menu } from "@opencode/ui/menu"
import { Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import type { ServerConnection } from "@/runtime/server/registry"
import { createSessionArchiver, sessionArchiveAction } from "./commands/archive-session"

export function ArchiveMenuItem(props: {
  action: ReturnType<typeof sessionArchiveAction>
  onSelect: (archived: boolean) => void
}) {
  const language = useLanguage()

  return (
    <Show when={props.action}>
      {(action) => (
        <Menu.Item
          // Selection runs on pointerup. Don't let the tap click the row exposed when this menu closes.
          on:touchend={(event: TouchEvent) => event.preventDefault()}
          onSelect={() => props.onSelect(action() === "archive")}
        >
          {language.t(action() === "archive" ? "common.archive" : "sidebar.inbox.unarchive")}
        </Menu.Item>
      )}
    </Show>
  )
}

export function SessionArchiveMenuItem(props: { server: ServerConnection.Key; session: SessionInfo | undefined }) {
  const platform = usePlatform()
  const archive = createSessionArchiver()
  const action = () => sessionArchiveAction(props.session)

  return (
    <Show when={platform.platform === "web"}>
      <ArchiveMenuItem
        action={action()}
        onSelect={(archived) => {
          const session = props.session

          if (session) void archive(props.server, session, archived)
        }}
      />
    </Show>
  )
}
