import { Badge } from "@opencode/ui/badge"
import { createUniqueId, Show, splitProps } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useSettings } from "@/settings/model"
import { SettingsRow, type SettingsRowProps } from "@/settings/row"

type Origin = "opencode" | "sionscode" | "unknown"

export function LabRow(props: SettingsRowProps & { origin: Origin }) {
  const [local, row] = splitProps(props, ["title", "origin"])
  const language = useLanguage()
  const settings = useSettings()
  const id = createUniqueId()
  const name = () => language.t(`settings.experimental.origin.${local.origin}`)

  return (
    <SettingsRow
      {...row}
      titleId={settings.general.showLabOrigins() ? id : undefined}
      title={
        <span class="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span>{local.title}</span>
          <Show when={settings.general.showLabOrigins()}>
            <Badge
              data-lab-origin={local.origin}
              title={
                local.origin === "unknown" ? undefined : language.t("settings.experimental.origin.label", { name: name() })
              }
            >
              <bdi>{name()}</bdi>
            </Badge>
          </Show>
        </span>
      }
    />
  )
}
