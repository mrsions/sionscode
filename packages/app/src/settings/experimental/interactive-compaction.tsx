import { Show } from "solid-js"
import { useServerSDK } from "@/runtime/server/client"
import { useServerSwitches } from "../configuration/server-switches"
import { useLanguage } from "@/runtime/i18n/language"
import { useSettings } from "../model"
import { LabSwitch } from "./lab-row"

export function InteractiveCompaction() {
  const language = useLanguage()
  const settings = useSettings()

  return (
    <LabSwitch
      origin="sionscode"
      example={undefined}
      action="settings-interactive-compaction"
      feedbackKey="interactiveCompaction"
      title={language.t("settings.interactiveCompaction.title")}
      description={language.t("settings.interactiveCompaction.description")}
      checked={settings.general.interactiveCompaction()}
      onChange={settings.general.setInteractiveCompaction}
    />
  )
}

// This is the server's Labs preference, not a separate browser toggle.
export function CacheAwareCompaction() {
  const language = useLanguage()
  const sdk = useServerSDK()
  const { query, change } = useServerSwitches(() => sdk)
  const key = "cache_aware_compaction"
  const item = () => query.data?.switches.find((entry) => entry.key === key)

  return (
    <Show when={item()}>
      {(flag) => (
        <LabSwitch
          origin="sionscode"
          example={undefined}
          action="settings-cache-aware-compaction"
          feedbackKey={key}
          title={language.t("settings.configuration.key.experimental.cache_aware_compaction")}
          description={language.t("settings.experimental.detail.cache_aware_compaction")}
          checked={flag().enabled}
          disabled={!flag().writable || change.isPending}
          onChange={(enabled) => {
            const data = query.data

            if (data) change.mutate({ sdk, key, enabled, revision: data.revision })
          }}
        />
      )}
    </Show>
  )
}
