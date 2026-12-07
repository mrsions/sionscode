import { Settings } from "@opencode/schema/settings"
import { Button } from "@opencode/ui/button"
import { TextField } from "@opencode/ui/text-field"
import { createSignal, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import type { ReferenceDraft } from "./machine"

export function ReferenceAlias(props: { disabled: boolean; open: (key: string) => void }) {
  const language = useLanguage()
  const [name, setName] = createSignal("")
  const key = () => Settings.referenceKey(name())

  return (
    <form
      class="configuration-file"
      onSubmit={(event) => {
        event.preventDefault()
        const alias = key()

        if (alias && !props.disabled) props.open(alias)
      }}
    >
      <TextField
        label={language.t("settings.configuration.referenceAlias")}
        value={name()}
        onChange={setName}
        disabled={props.disabled}
      />
      <Show when={name() && !key()}>
        <p role="status">{language.t("settings.configuration.referenceAliasInvalid")}</p>
      </Show>
      <div>
        <Button type="submit" variant="neutral" disabled={props.disabled || !key()}>
          {language.t("settings.configuration.openReference")}
        </Button>
      </div>
    </form>
  )
}

export function ReferenceInputs(props: {
  value: ReferenceDraft
  disabled: boolean
  onChange: (value: ReferenceDraft) => void
}) {
  const language = useLanguage()

  return (
    <div class="configuration-file">
      <TextField
        label={language.t("settings.configuration.referencePath")}
        description={language.t("settings.configuration.referencePathHint")}
        value={props.value.path}
        disabled={props.disabled}
        onChange={(path) => props.onChange({ ...props.value, path })}
      />
      <TextField
        label={language.t("settings.configuration.referenceDescription")}
        value={props.value.description ?? ""}
        disabled={props.disabled}
        onChange={(description) => props.onChange({ ...props.value, description: description || undefined })}
      />
      <label class="configuration-scope">
        {language.t("settings.configuration.referenceHidden")}
        <select
          value={String(props.value.hidden ?? "")}
          disabled={props.disabled}
          onChange={(event) => {
            const value = event.currentTarget.value
            props.onChange({ ...props.value, hidden: value === "" ? undefined : value === "true" })
          }}
        >
          <option value="">{language.t("settings.configuration.referenceDefault")}</option>
          <option value="true">{language.t("settings.configuration.on")}</option>
          <option value="false">{language.t("settings.configuration.off")}</option>
        </select>
      </label>
    </div>
  )
}
