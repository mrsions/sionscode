import { TextField } from "@opencode/ui/text-field"
import { Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import type { WarmingDraft } from "./machine"

export function WarmingInputs(props: {
  value: WarmingDraft
  disabled: boolean
  onChange: (value: WarmingDraft) => void
}) {
  const language = useLanguage()

  return (
    <div class="configuration-file">
      <label class="configuration-scope">
        {language.t("settings.configuration.key.warming")}
        <select
          value={String(props.value.enabled)}
          disabled={props.disabled}
          onChange={(event) => props.onChange({ ...props.value, enabled: event.currentTarget.value === "true" })}
        >
          <option value="false">{language.t("settings.configuration.off")}</option>
          <option value="true">{language.t("settings.configuration.on")}</option>
        </select>
      </label>
      <Show when={props.value.enabled}>
        <TextField
          label={language.t("settings.configuration.warmingPrompt")}
          description={language.t("settings.configuration.warmingPromptHint")}
          multiline
          value={props.value.prompt ?? ""}
          disabled={props.disabled}
          onChange={(prompt) => props.onChange({ ...props.value, prompt: prompt || undefined })}
        />
        <TextField
          label={language.t("settings.configuration.warmingInterval")}
          description={language.t("settings.configuration.warmingIntervalHint")}
          value={props.value.interval ?? ""}
          disabled={props.disabled}
          onChange={(interval) => props.onChange({ ...props.value, interval: interval || undefined })}
        />
        <TextField
          label={language.t("settings.configuration.warmingDuration")}
          description={language.t("settings.configuration.warmingDurationHint")}
          value={props.value.duration ?? ""}
          disabled={props.disabled}
          onChange={(duration) => props.onChange({ ...props.value, duration: duration || undefined })}
        />
        <TextField
          label={language.t("settings.configuration.warmingLimit")}
          description={language.t("settings.configuration.warmingLimitHint")}
          value={props.value.max_attempts ?? ""}
          disabled={props.disabled}
          onChange={(limit) => props.onChange({ ...props.value, max_attempts: limit || undefined })}
        />
        <label class="configuration-scope">
          {language.t("settings.configuration.warmingActivity")}
          <select
            value={props.value.activity ?? ""}
            disabled={props.disabled}
            onChange={(event) => props.onChange({ ...props.value, activity: event.currentTarget.value || undefined })}
          >
            <option value="">{language.t("settings.configuration.warmingRequests")}</option>
            <option value="session">{language.t("settings.configuration.warmingSession")}</option>
            <option value="location">{language.t("settings.configuration.warmingLocation")}</option>
          </select>
        </label>
      </Show>
    </div>
  )
}
