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
      title={language.t("settings.interactiveCompaction.title")}
      description={language.t("settings.interactiveCompaction.description")}
      checked={settings.general.interactiveCompaction()}
      onChange={settings.general.setInteractiveCompaction}
    />
  )
}
