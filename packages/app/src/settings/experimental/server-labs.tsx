import { useMutation, useQuery, useQueryClient } from "@tanstack/solid-query"
import { Switch } from "@opencode/ui/switch"
import { For, onCleanup, Show } from "solid-js"
import type { ServerSDK } from "@/runtime/server/client"
import { useLanguage } from "@/runtime/i18n/language"
import { SettingsList } from "@/settings/list"
import { SettingsRow } from "@/settings/row"
import { configurationLabel, configurationDescription } from "@/settings/configuration/labels"
import { configurationCatalog } from "@/settings/configuration/catalog"
import { SettingsServerSwitcher } from "@/settings/servers/switcher"
import { showToast } from "@/shell/notifications/toast"
import { errorMessage } from "@/shell/layout/helpers"

export function ServerLabs(props: { sdk: ServerSDK }) {
  const language = useLanguage()
  const cache = useQueryClient()
  const sdk = props.sdk
  const key = [sdk.scope, "server-labs"]

  const query = useQuery(() => ({
    queryKey: key,
    queryFn: ({ signal }) => sdk.api.experimental.settings.labs({}, { signal }),
    retry: false,
  }))

  onCleanup(
    sdk.event.on("config.updated", () => {
      void cache.invalidateQueries({ queryKey: key })
    }),
  )

  const change = useMutation(() => ({
    mutationFn: (input: { key: string; enabled: boolean; revision: string }) =>
      sdk.api.experimental.settings.setLab(input),
    onSuccess: (data) => {
      cache.setQueryData(key, data)
      void cache.invalidateQueries({ queryKey: configurationCatalog(sdk).queryKey })
    },
    onError: (error) => {
      showToast({ variant: "error", title: language.t("common.requestFailed"), description: errorMessage(error, "") })
      void cache.invalidateQueries({ queryKey: key })
    },
  }))

  return (
    <div class="settings-section">
      <h3 class="settings-section-title">{language.t("settings.experimental.serverLabs")}</h3>
      <SettingsServerSwitcher />
      <Show when={query.isError}>
        <p>{language.t("settings.experimental.serverLabsUnavailable")}</p>
      </Show>
      <SettingsList>
        <For each={query.data?.switches}>
          {(item) => (
            <SettingsRow
              title={configurationLabel(language.t, `experimental.${item.key}`, item.key)}
              description={configurationDescription(language.t, item.description)}
            >
              <Switch
                checked={item.enabled}
                disabled={!item.writable || change.isPending}
                onChange={(enabled) => {
                  const data = query.data

                  if (data) change.mutate({ key: item.key, enabled, revision: data.revision })
                }}
                hideLabel
              >
                {configurationLabel(language.t, `experimental.${item.key}`, item.key)}
              </Switch>
            </SettingsRow>
          )}
        </For>
      </SettingsList>
    </div>
  )
}
