import { useMutation, useQuery, useQueryClient } from "@tanstack/solid-query"
import { ConfigFlag } from "@opencode/schema/config/flag"
import { Switch } from "@opencode/ui/switch"
import { createEffect, createMemo, For, onCleanup, Show, type JSX } from "solid-js"
import type { ServerSDK } from "@/runtime/server/client"
import { useLanguage } from "@/runtime/i18n/language"
import { SettingsList } from "@/settings/list"
import { LabRow } from "./lab-row"
import { configurationLabel, configurationDescription } from "@/settings/configuration/labels"
import { configurationCatalog, serverLabsQuery } from "@/settings/configuration/catalog"
import { SettingsServerSwitcher } from "@/settings/servers/switcher"
import { showToast } from "@/shell/notifications/toast"
import { errorMessage } from "@/shell/layout/helpers"
import { labGroups, labTarget, serverLabGroup, type LabGroup } from "./groups"

function serverLabOrigin(key: string) {
  if (Object.hasOwn(ConfigFlag.sionscode, key)) return "sionscode"

  if (Object.hasOwn(ConfigFlag.registry, key)) return "opencode"

  // A connected server may advertise flags this browser build has never seen.
  return "unknown"
}

function LabScope(props: { scope: "client" | "local" | "server"; children: JSX.Element }) {
  const language = useLanguage()
  const title = () => language.t(`settings.experimental.scope.${props.scope}`)

  return (
    <div class="settings-lab-scope" role="group" aria-label={title()}>
      <h4 class="text-11-regular text-v2-text-text-muted">{title()}</h4>
      <SettingsList>{props.children}</SettingsList>
    </div>
  )
}

export function LabGroups(props: {
  sdk?: ServerSDK
  controls: Partial<Record<LabGroup, JSX.Element>>
  localTools?: JSX.Element
}) {
  const language = useLanguage()
  const cache = useQueryClient()
  const query = useQuery(() => serverLabsQuery(props.sdk))

  createEffect(() => {
    const sdk = props.sdk

    if (!sdk) return
    onCleanup(
      sdk.event.on("config.updated", () => {
        void cache.invalidateQueries({ queryKey: serverLabsQuery(sdk).queryKey })
      }),
    )
  })

  const change = useMutation(() => ({
    mutationFn: (input: { sdk: ServerSDK; key: string; enabled: boolean; revision: string }) =>
      input.sdk.api.experimental.settings.setLab(
        { key: input.key, enabled: input.enabled, revision: input.revision },
        { signal: AbortSignal.timeout(15_000) },
      ),
    onSuccess: (data, input) => {
      cache.setQueryData(serverLabsQuery(input.sdk).queryKey, data)
      void cache.invalidateQueries({ queryKey: configurationCatalog(input.sdk).queryKey })
    },
    onError: (error, input) => {
      showToast({ variant: "error", title: language.t("common.requestFailed"), description: errorMessage(error, "") })
      void cache.invalidateQueries({ queryKey: serverLabsQuery(input.sdk).queryKey })
    },
  }))

  const switches = createMemo(() => (query.isSuccess ? query.data.switches : []))

  const visible = createMemo(() =>
    labGroups.filter(
      (group) =>
        props.controls[group] ||
        (group === "tools" && props.localTools) ||
        switches().some((item) => serverLabGroup(item.key) === group),
    ),
  )

  return (
    <div class="settings-section-stack">
      <SettingsServerSwitcher />
      <Show when={query.isError}>
        <p>{language.t("settings.experimental.serverLabsUnavailable")}</p>
      </Show>
      <For each={visible()}>
        {(group) => {
          const items = createMemo(() => switches().filter((item) => serverLabGroup(item.key) === group))
          const title = () => language.t(`settings.experimental.group.${group}`)

          return (
            <section class="settings-section" aria-label={title()} data-focus-scope>
              <h3 class="settings-section-title">{title()}</h3>
              <Show when={group === "files"}>
                <p class="text-12-regular text-v2-text-text-muted">
                  {language.t("settings.experimental.files.description")}
                </p>
              </Show>
              <Show when={props.controls[group]}>
                <LabScope scope="client">{props.controls[group]}</LabScope>
              </Show>
              <Show when={group === "tools" && props.localTools}>
                {(tools) => <LabScope scope="local">{tools()}</LabScope>}
              </Show>
              <Show when={items().length}>
                <LabScope scope="server">
                  <For each={items()}>
                    {(item) => (
                      <LabRow
                        origin={serverLabOrigin(item.key)}
                        flagKey={item.key}
                        title={configurationLabel(language.t, `experimental.${item.key}`, item.key)}
                        description={configurationDescription(language.t, item.description)}
                      >
                        <Switch
                          data-action={labTarget(item.key)}
                          checked={item.enabled}
                          disabled={!item.writable || change.isPending}
                          onChange={(enabled) => {
                            const data = query.data
                            const sdk = props.sdk

                            if (data && sdk) change.mutate({ sdk, key: item.key, enabled, revision: data.revision })
                          }}
                          hideLabel
                        >
                          {configurationLabel(language.t, `experimental.${item.key}`, item.key)}
                        </Switch>
                      </LabRow>
                    )}
                  </For>
                </LabScope>
              </Show>
            </section>
          )
        }}
      </For>
    </div>
  )
}
