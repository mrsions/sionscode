import { createUniqueId, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode/ui/button"
import { Switch } from "@opencode/ui/switch"
import { TextInput } from "@opencode/ui/text-input"
import { nativePath, type NativePathMapping } from "@opencode/util/native-path"
import { useLanguage } from "@/runtime/i18n/language"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { SettingsList } from "@/settings/list"
import { SettingsRow } from "@/settings/row"

export function NativePathsSettings(props: { server: ServerConnection.Any }) {
  const language = useLanguage()
  const registry = useServers()
  const settings = registry.nativePaths
  const key = () => ServerConnection.key(props.server)

  const local = () => {
    const server = settings.localServer()

    return !!server && ServerConnection.key(server) === key()
  }

  const sourceKey = (value: string) => {
    const path = nativePath(value)

    return path?.windows ? path.path.toLowerCase() : path?.path
  }

  const unique = (value: string, skip?: number) =>
    settings.mappings(key()).every((item, index) => index === skip || sourceKey(item.source) !== sourceKey(value))

  return (
    <section class="settings-section" aria-label={language.t("nativePaths.title")}>
      <h3 class="settings-section-title">{language.t("nativePaths.title")}</h3>
      <SettingsList>
        <SettingsRow
          title={language.t("nativePaths.local.title")}
          description={language.t("nativePaths.local.description")}
        >
          <Switch hideLabel checked={local()} onChange={(checked) => settings.setLocalServer(checked ? key() : "")}>
            {language.t("nativePaths.local.title")}
          </Switch>
        </SettingsRow>
      </SettingsList>
      <p class="text-12-regular text-v2-text-text-muted">{language.t("nativePaths.description")}</p>
      <h4 class="settings-section-title">{language.t("nativePaths.mappings.title")}</h4>
      <p class="text-12-regular text-v2-text-text-muted">{language.t("nativePaths.mappings.description")}</p>
      <div class="flex flex-col gap-3" data-focus-scope>
        <For each={settings.mappings(key())}>
          {(mapping, index) => (
            <MappingForm
              mapping={mapping}
              unique={(value) => unique(value, index())}
              onSave={(value) =>
                settings.setMappings(
                  key(),
                  settings.mappings(key()).map((item, i) => (i === index() ? value : item)),
                )
              }
              onRemove={() =>
                settings.setMappings(
                  key(),
                  settings.mappings(key()).filter((_, i) => i !== index()),
                )
              }
            />
          )}
        </For>
        <MappingForm
          unique={unique}
          onSave={(mapping) => settings.setMappings(key(), [...settings.mappings(key()), mapping])}
        />
      </div>
    </section>
  )
}

function MappingForm(props: {
  mapping?: NativePathMapping
  unique: (source: string) => boolean
  onSave: (mapping: NativePathMapping) => void
  onRemove?: () => void
}) {
  const language = useLanguage()
  const errorID = createUniqueId()
  const [draft, setDraft] = createStore({ source: props.mapping?.source ?? "", target: props.mapping?.target ?? "" })
  const sourceValid = () => !!nativePath(draft.source) && props.unique(draft.source)
  const valid = () => sourceValid() && !!nativePath(draft.target)
  const invalid = () => !!(draft.source || draft.target) && !valid()

  return (
    <form
      class="flex flex-col gap-2 rounded-md border border-v2-border-border-base p-3"
      onSubmit={(event) => {
        event.preventDefault()

        if (!valid()) return
        props.onSave({ source: draft.source, target: draft.target })

        if (!props.mapping) setDraft({ source: "", target: "" })
      }}
    >
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label class="flex min-w-0 flex-col gap-1 text-12-regular">
          {language.t("nativePaths.mapping.source")}
          <TextInput
            dir="ltr"
            class="font-mono"
            value={draft.source}
            aria-label={language.t("nativePaths.mapping.source")}
            placeholder={language.t("nativePaths.mapping.source.placeholder")}
            invalid={!!draft.source && !sourceValid()}
            aria-describedby={invalid() ? errorID : undefined}
            onInput={(event) => setDraft("source", event.currentTarget.value)}
          />
        </label>
        <label class="flex min-w-0 flex-col gap-1 text-12-regular">
          {language.t("nativePaths.mapping.target")}
          <TextInput
            dir="ltr"
            class="font-mono"
            value={draft.target}
            aria-label={language.t("nativePaths.mapping.target")}
            placeholder={language.t("nativePaths.mapping.target.placeholder")}
            invalid={!!draft.target && !nativePath(draft.target)}
            aria-describedby={invalid() ? errorID : undefined}
            onInput={(event) => setDraft("target", event.currentTarget.value)}
          />
        </label>
      </div>
      <Show when={invalid()}>
        <p id={errorID} class="text-12-regular text-v2-text-text-muted">
          {language.t("nativePaths.mapping.invalid")}
        </p>
      </Show>
      <div class="flex justify-end gap-2">
        <Show when={props.onRemove}>
          <Button type="button" variant="ghost" onClick={() => props.onRemove?.()}>
            {language.t("common.delete")}
          </Button>
        </Show>
        <Button type="submit" variant="neutral" disabled={!valid()}>
          {language.t(props.mapping ? "common.save" : "nativePaths.mapping.add")}
        </Button>
      </div>
    </form>
  )
}
