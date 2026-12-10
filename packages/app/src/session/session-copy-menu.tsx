import { createMemo, Show } from "solid-js"
import type { SessionInfo } from "@opencode/client/promise"
import { Menu } from "@opencode/ui/menu"
import { writeClipboard } from "@opencode/session-ui/copy"
import { isFallbackTitle } from "@opencode/util/session-title-fallback"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import type { ServerConnection } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"
import { showToast } from "@/shell/notifications/toast"
import { useWebInteractions } from "@/settings/web-interactions"
import { sessionURL } from "@/shell/routes/session"

export function SessionCopyMenu(props: { server: ServerConnection.Key; session: SessionInfo | undefined }) {
  const language = useLanguage()
  const platform = usePlatform()
  const global = useGlobal()
  const enabled = useWebInteractions()

  // Home and inbox rows hold an index snapshot, so read the loaded session for a title renamed since.
  const session = createMemo(() => {
    const snapshot = props.session

    return snapshot ? (global.serverCtx(props.server)?.data.session.get(snapshot.id) ?? snapshot) : undefined
  })

  const copy = async (text: string, failure: { title: string; description: string }) => {
    try {
      const written = platform.writeClipboardText
        ? await platform.writeClipboardText(text).then(() => true)
        : await writeClipboard(text)

      if (!written) throw new Error(failure.description)
    } catch (err) {
      showToast({
        variant: "error",
        title: failure.title,
        description: err instanceof Error ? err.message : failure.description,
      })
    }
  }

  return (
    <Show when={session()}>
      {(session) => (
        <>
          <Menu.Sub gutter={4} overflowPadding={16} overlap>
            <Menu.SubTrigger class="[&_[data-slot=menu-v2-item-chevron]]:text-v2-icon-icon-muted">
              <span>{language.t("session.copy")}</span>
            </Menu.SubTrigger>
            <Menu.Portal>
              <Menu.SubContent class="min-w-[164px]">
                <Show when={enabled("linkMenu")}>
                  <Menu.Item
                    onSelect={() =>
                      void copy(sessionURL(props.server, session().id), {
                        title: language.t("provider.connect.copyFailed"),
                        description: language.t("common.requestFailed"),
                      })
                    }
                  >
                    {language.t("ui.textField.copyLink")}
                  </Menu.Item>
                </Show>
                <Menu.Item
                  onSelect={() =>
                    void copy(session().id, {
                      title: language.t("toast.session.copyID.failed.title"),
                      description: language.t("toast.session.copyID.failed.description"),
                    })
                  }
                >
                  {language.t("session.copy.id")}
                </Menu.Item>
                <Show when={!isFallbackTitle(session().title) && session().title}>
                  {(title) => (
                    <Menu.Item
                      onSelect={() =>
                        void copy(title(), {
                          title: language.t("session.reference.copyTitle.failed"),
                          description: language.t("common.requestFailed"),
                        })
                      }
                    >
                      {language.t("session.copy.title")}
                    </Menu.Item>
                  )}
                </Show>
                <Menu.Item
                  onSelect={() =>
                    void copy(session().projectID, {
                      title: language.t("toast.project.copyID.failed.title"),
                      description: language.t("toast.project.copyID.failed.description"),
                    })
                  }
                >
                  {language.t("session.copy.projectID")}
                </Menu.Item>
              </Menu.SubContent>
            </Menu.Portal>
          </Menu.Sub>
          <Show when={enabled("linkMenu")}>
            <Menu.Item onSelect={() => platform.openExternal(sessionURL(props.server, session().id))}>
              {language.t("webLink.open")}
            </Menu.Item>
          </Show>
        </>
      )}
    </Show>
  )
}
