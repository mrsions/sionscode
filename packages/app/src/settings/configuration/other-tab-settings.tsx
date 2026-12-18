import { Switch } from "@opencode/ui/switch"
import { useLanguage } from "@/runtime/i18n/language"
import { useSettings } from "../model"

export function OtherTabSettings() {
  const language = useLanguage()
  const settings = useSettings()

  return (
    <Switch
      checked={settings.general.showOtherTabSettings()}
      onChange={settings.general.setShowOtherTabSettings}
      data-action="settings-show-other-tabs"
    >
      {language.t("settings.configuration.showOtherTabs")}
    </Switch>
  )
}
