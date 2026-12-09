import { useQuery } from "@tanstack/solid-query"
import { createSignal, For, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import type { ServerSDK } from "@/runtime/server/client"
import type { SettingsInspection } from "./machine"

export function configurationOrigins(inspection: SettingsInspection, key: string) {
  const ids = inspection.origins[key]

  return inspection.sources.filter((source) => (ids ? ids.includes(source.id) : source.keys.includes(key)))
}

export function ConfigurationOrigins(props: { inspection: SettingsInspection; field: string }) {
  const language = useLanguage()
  const origins = () => configurationOrigins(props.inspection, props.field)

  return (
    <div class="configuration-origins">
      <code dir="ltr">{props.field}</code>
      <For each={origins()} fallback={<span>{language.t("settings.configuration.inherited")}</span>}>
        {(source) => (
          <div>
            {language.t(`settings.configuration.source.${source.kind}`)}
            <Show when={source.path}>{(path) => <code dir="ltr">{path()}</code>}</Show>
          </div>
        )}
      </For>
    </div>
  )
}

// Native controls keep their own read/write API. Inspect their configuration source only on demand.
export function NativeConfigurationSource(props: { sdk: ServerSDK; field: string }) {
  const language = useLanguage()
  const [open, setOpen] = createSignal(false)

  const query = useQuery(() => ({
    queryKey: [props.sdk.scope, "settings-native-sources"],
    queryFn: ({ signal }) => props.sdk.api.experimental.settings.inspect({ scope: "global" }, { signal }),
    enabled: open(),
    retry: false,
  }))

  return (
    <details class="configuration configuration-native-origin" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{language.t("settings.configuration.sources")}</summary>
      <Show
        when={query.data}
        fallback={language.t(query.isError ? "settings.configuration.loadFailed" : "common.loading")}
      >
        {(data) => <ConfigurationOrigins inspection={data()} field={props.field} />}
      </Show>
    </details>
  )
}
