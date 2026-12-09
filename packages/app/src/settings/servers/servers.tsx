import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { createMemo, For, Show, type Component, type JSX } from "solid-js"
import { ServerRowMenu } from "@/servers/registry/row-menu"
import { ServerHealthIndicator } from "@/servers/registry/row"
import { PluginServerRow } from "@/servers/registry/plugin-row"
import { AddServerMenu } from "@/servers/registry/add-menu"
import { useLanguage } from "@/runtime/i18n/language"
import { ServerConnection } from "@/runtime/server/registry"
import { useServerCollectionController } from "@/servers/registry/controller"
import { DialogServer } from "@/servers/connect/dialog"
import { SettingsList } from "@/settings/list"
import { ShellSetting } from "@/settings/general/general"
import { createServerShellController } from "@/settings/general/controllers"
import type { SettingsServer } from "./inventory"
import { serverPagesConnection, unauthorizedHttpServer } from "./machine"
import { NativeConfigurationSource } from "../configuration/origins"
import { useServerCtx } from "@/runtime/server/runtime"
import { NativePathsSettings } from "./native-paths"
import "@/settings/settings.css"

/** The only server's connection and preferences. */
export const SettingsServerGeneral: Component<{
  configuration?: () => JSX.Element
  entry: SettingsServer
  onAddServer: () => void
}> = (props) => {
  const language = useLanguage()

  return (
    <>
      <SettingsServersHeader title={language.t("settings.section.server")} onAddServer={props.onAddServer} />

      <div class="settings-tab-body settings-tab-body--sectioned">
        <section class="settings-section settings-server-connection" data-component="settings-server-connection">
          <h3 class="settings-section-title">{language.t("settings.server.section.connection")}</h3>
          <SettingsList>
            <ServerConnectionRow entry={props.entry} />
          </SettingsList>
        </section>

        <Show when={serverPagesConnection(props.entry.availability)} keyed>
          {(server) => (
            <section class="settings-section">
              <h3 class="settings-section-title">{language.t("settings.tab.preferences")}</h3>
              <SettingsList>
                <ServerShell server={server} />
              </SettingsList>
              <Show when={props.configuration}>
                <ShellOrigin server={server} />
              </Show>
            </section>
          )}
        </Show>
        <Show when={props.entry.connection}>{(server) => <NativePathsSettings server={server()} />}</Show>
        {props.configuration?.()}
      </div>
    </>
  )
}

/** Every server, each with its connection and terminal shell. */
export const SettingsServerList: Component<{
  configuration?: () => JSX.Element
  servers: readonly SettingsServer[]
  /** The server whose shell row search results reveal. */
  selected?: string
  onAddServer: () => void
  onServerChange: (server: ServerConnection.Any) => void
}> = (props) => {
  const language = useLanguage()
  const controller = useServerCollectionController()

  return (
    <>
      <SettingsServersHeader title={language.t("settings.tab.servers")} onAddServer={props.onAddServer} />

      <div class="settings-tab-body settings-tab-body--sectioned">
        <For each={props.servers}>
          {(entry) => (
            <section
              class="settings-section settings-server-connection"
              data-component="settings-server-connection"
              data-server-hidden={controller.connection.isHidden(entry.key) ? "true" : undefined}
              aria-label={entry.name}
            >
              <SettingsList>
                <ServerConnectionRow
                  entry={entry}
                  onServerChange={props.onServerChange}
                  shellMenu
                  action={entry.key === props.selected ? undefined : `settings-shell:${entry.key}`}
                />
              </SettingsList>
              <Show when={entry.key === props.selected && !!props.configuration}>
                <Show when={!entry.source?.entry.row && serverPagesConnection(entry.availability)} keyed>
                  {(server) => <ShellOrigin server={server} />}
                </Show>
                {props.configuration?.()}
              </Show>
              <Show when={entry.connection}>{(server) => <NativePathsSettings server={server()} />}</Show>
            </section>
          )}
        </For>
      </div>
    </>
  )
}

function SettingsServersHeader(props: { title: string; onAddServer: () => void }) {
  const language = useLanguage()

  return (
    <div class="settings-tab-header">
      <div class="settings-tab-header-row">
        <div class="flex min-w-0 flex-col gap-1">
          <h2 class="settings-tab-title">{props.title}</h2>
          <span class="text-11-regular text-v2-text-text-muted">{language.t("settings.servers.description")}</span>
        </div>
        <div class="settings-tab-header-actions">
          <AddServerMenu onAddServer={props.onAddServer} />
        </div>
      </div>
    </div>
  )
}

function ServerConnectionRow(props: {
  entry: SettingsServer
  onServerChange?: (server: ServerConnection.Any) => void
  shellMenu?: boolean
  /** Search reveals the row with the default action; the Servers page names the other servers' rows apart. */
  action?: string
}) {
  const dialog = useDialog()
  const language = useLanguage()
  const controller = useServerCollectionController()
  const health = createMemo(() => controller.collection.health()[props.entry.key])
  const hidden = () => controller.connection.isHidden(props.entry.key)

  const edit = (server: ServerConnection.Http) =>
    void dialog.push(() => <DialogServer mode="edit" server={server} onSave={props.onServerChange} />)

  return (
    <Show
      when={props.entry.source?.entry.row ? props.entry.key : undefined}
      keyed
      fallback={
        <Show when={props.entry.connection}>
          {(server) => (
            <div class="settings-servers-row">
              <div class="settings-servers-lead">
                <ServerHealthIndicator health={health()} />
                <div class="settings-servers-copy">
                  <span class="flex min-w-0 items-center gap-1.5">
                    <bdi class="settings-servers-name truncate" dir="auto">
                      {props.entry.name}
                    </bdi>
                    <Show when={hidden()}>
                      <span class="shrink-0 rounded-[3px] border border-v2-border-border-base px-1 py-0.5 text-[9px] leading-none text-v2-text-text-muted">
                        {language.t("settings.servers.hidden")}
                      </span>
                    </Show>
                  </span>
                  <bdi class="settings-servers-meta" dir="ltr">
                    {ServerConnection.http(server())?.url}
                  </bdi>
                </div>
              </div>
              <div class="settings-servers-actions">
                <Show when={unauthorizedHttpServer(props.entry.availability)}>
                  {(http) => (
                    <Button size="small" variant="neutral" onClick={() => edit(http())}>
                      {language.t("server.action.authenticate")}
                    </Button>
                  )}
                </Show>
                <Show
                  when={props.shellMenu && serverPagesConnection(props.entry.availability)}
                  keyed
                  fallback={<ServerRowMenu server={server()} domain={controller} onEdit={edit} />}
                >
                  {(ready) => (
                    <ServerRowMenu
                      server={server()}
                      domain={controller}
                      onEdit={edit}
                      shell={createServerShellController(() => ready)}
                      action={props.action ?? "settings-shell"}
                    />
                  )}
                </Show>
              </div>
            </div>
          )}
        </Show>
      }
    >
      {(key) => <PluginServerRow server={key} controller={controller} />}
    </Show>
  )
}

function ShellOrigin(props: { server: ServerConnection.Any }) {
  const context = useServerCtx(() => props.server)

  return <Show when={context()?.sdk}>{(sdk) => <NativeConfigurationSource sdk={sdk()} field="shell" />}</Show>
}

function ServerShell(props: { server: ServerConnection.Any }) {
  const controller = createServerShellController(() => props.server)

  return <ShellSetting controller={controller} />
}
