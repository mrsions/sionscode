import { Button } from "@opencode/ui/button"
import { TextInput } from "@opencode/ui/text-input"
import { createSignal, Show, type JSX } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { ModelTargets } from "./targets"
import { useFallbackSettings } from "./state"

export function SettingsFallback(props: { headerAction?: JSX.Element; directory?: string }) {
  const language = useLanguage()
  const settings = useFallbackSettings()
  const [draft, setDraft] = createSignal("")
  const data = () => settings.query.data

  const source = () => {
    switch (data()?.keySource) {
      case "settings":
        return language.t("settings.fallback.source.settings")
      case "environment":
        return language.t("settings.fallback.source.environment")
      default:
        return language.t("settings.fallback.source.none")
    }
  }

  const saveKey = async () => {
    if (await settings.save({ apiKey: draft() })) setDraft("")
  }

  return (
    <>
      <div class="settings-tab-header">
        <div class="settings-tab-header-row">
          <h2 class="settings-tab-title">{language.t("settings.fallback.title")}</h2>
          <div class="settings-tab-header-actions">{props.headerAction}</div>
        </div>
      </div>
      <div class="settings-tab-body settings-tab-body--sectioned">
        <Show
          when={data()}
          fallback={
            <div>
              {language.t(settings.query.isError ? "common.requestFailed" : "common.loading")}
              <Show when={settings.query.isError}>
                <Button onClick={() => void settings.query.refetch()}>{language.t("common.retry")}</Button>
              </Show>
            </div>
          }
        >
          {(current) => (
            <>
              <ModelTargets settings={settings} data={current()} directory={props.directory} />
              <details class="settings-section settings-fallback-benchmarks">
                <summary class="settings-section-title">{language.t("settings.fallback.benchmarks")}</summary>
                <p>{language.t("settings.fallback.aaDescription")}</p>
                <label for="settings-fallback-api-key">{language.t("settings.fallback.key")}</label>
                <div class="settings-fallback-actions">
                  <TextInput
                    id="settings-fallback-api-key"
                    type="password"
                    autocomplete="new-password"
                    value={draft()}
                    disabled={settings.busy()}
                    onInput={(e) => setDraft(e.currentTarget.value)}
                  />
                  <Button disabled={!draft().trim() || settings.busy()} onClick={() => void saveKey()}>
                    {language.t("common.save")}
                  </Button>
                  <Show when={current().keySource === "settings"}>
                    <Button disabled={settings.busy()} onClick={() => void settings.save({ apiKey: "" })}>
                      {language.t("settings.fallback.clear")}
                    </Button>
                  </Show>
                  <Button
                    disabled={settings.busy() || current().keySource === "none"}
                    onClick={() => void settings.save()}
                  >
                    {language.t("settings.fallback.refresh")}
                  </Button>
                </div>
                <p>{source()}</p>
                <Show when={current().updatedAt}>
                  {(time) => (
                    <p>
                      {language.t("settings.fallback.updated", {
                        time: new Date(time()).toLocaleString(language.intl()),
                      })}
                    </p>
                  )}
                </Show>
                <Show when={current().error}>{(error) => <p role="status">{error()}</p>}</Show>
              </details>
            </>
          )}
        </Show>
      </div>
    </>
  )
}
