import { Button } from "@opencode/ui/button"
import { Select } from "@opencode/ui/select"
import { TextInput } from "@opencode/ui/text-input"
import { useTheme } from "@opencode/ui/theme/context"
import { uuid } from "@opencode/util/uuid"
import { createMemo, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"
import { SettingsList } from "@/settings/list"
import { SettingsRow } from "@/settings/row"
import { useSettings } from "@/settings/model"
import { useWebSettingsProfiles } from "./state"
import { useProfileSync } from "./provider"

export function ProfileSettings() {
  const profiles = useWebSettingsProfiles()
  const sync = useProfileSync()
  const settings = useSettings()
  const language = useLanguage()
  const theme = useTheme()

  if (!profiles || !sync) return null

  const [draft, setDraft] = createStore({ name: "", id: uuid() })
  const options = createMemo(() => [{ id: "", name: language.t("settings.profiles.browser") }, ...profiles.names()])
  const changed = () => Object.keys(profiles.overrides()).length > 0

  const canCreate = () =>
    sync.writable() && !!draft.name.trim() && !profiles.names().some((profile) => profile.name === draft.name.trim())

  const create = () => {
    if (!canCreate()) return
    const id = draft.id

    const values = {
      ...settings.profileSnapshot(),
      theme: JSON.stringify(theme.committedThemeId()),
      scheme: JSON.stringify(theme.colorScheme()),
      locale: JSON.stringify(language.locale()),
    }

    void sync.write(id, values, draft.name.trim()).then(
      () => {
        if (draft.id === id) setDraft({ name: "", id: uuid() })
      },
      () => {},
    ) // The mutation exposes the failure below and keeps the draft for retry.
  }

  return (
    <Show when={profiles.enabled()}>
      <section class="settings-section" aria-label={language.t("settings.profiles.title")}>
        <h3 class="settings-section-title">{language.t("settings.profiles.title")}</h3>
        <SettingsList>
          <SettingsRow
            title={language.t("settings.profiles.source")}
            description={language.t("settings.profiles.source.description")}
          >
            <Select
              aria-label={language.t("settings.profiles.source")}
              data-action="settings-profile-source"
              options={options()}
              current={options().find((option) => option.id === profiles.selected())}
              value={(option) => option.id || "browser"}
              label={(option) => option.name}
              onSelect={(option) => option && profiles.select(option.id)}
            />
          </SettingsRow>
          <Show when={profiles.selected()}>
            <SettingsRow
              title={language.t("settings.profiles.edits")}
              description={
                <span role="status">
                  {language.t(changed() ? "settings.profiles.edits.local" : "settings.profiles.edits.following")}
                </span>
              }
            >
              <div class="flex flex-wrap justify-end gap-2">
                <Button variant="ghost-muted" disabled={!changed()} onClick={profiles.clear}>
                  {language.t("settings.profiles.revert")}
                </Button>
                <Button
                  variant="neutral"
                  disabled={!changed() || !sync.writable()}
                  onClick={() => void sync.write(profiles.selected(), profiles.overrides()).catch(() => {})}
                >
                  {language.t("settings.profiles.save")}
                </Button>
              </div>
            </SettingsRow>
          </Show>
          <SettingsRow
            title={language.t("settings.profiles.create")}
            description={language.t("settings.profiles.create.description")}
          >
            <form
              class="flex max-w-full flex-wrap items-center justify-end gap-2"
              onSubmit={(event) => {
                event.preventDefault()
                create()
              }}
            >
              <div class="w-40 max-w-full">
                <TextInput
                  aria-label={language.t("settings.profiles.name")}
                  placeholder={language.t("settings.profiles.name")}
                  maxLength={64}
                  value={draft.name}
                  onInput={(event) => setDraft({ name: event.currentTarget.value, id: uuid() })}
                />
              </div>
              <Button type="submit" variant="neutral" disabled={!canCreate()}>
                {language.t("settings.profiles.create")}
              </Button>
            </form>
          </SettingsRow>
        </SettingsList>
        <Show when={sync.loading()}>
          <p role="status" class="text-13-regular text-v2-text-text-muted">
            {language.t("settings.profiles.loading")}
          </p>
        </Show>
        <Show when={sync.failed()}>
          <div class="flex flex-wrap items-center gap-2">
            <span role="status">{language.t("settings.profiles.unavailable")}</span>
            <Button variant="neutral" onClick={sync.refresh}>
              {language.t("common.retry")}
            </Button>
          </div>
        </Show>
        <Show when={sync.saveFailed()}>
          <p role="alert">{language.t("settings.profiles.saveFailed")}</p>
        </Show>
      </section>
    </Show>
  )
}
