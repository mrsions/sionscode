import { useNativePathsSupported } from "@/runtime/platform/native-paths"
import { useServerSwitches } from "../configuration/server-switches"
import { createUniqueId, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode/ui/button"
import { Switch } from "@opencode/ui/switch"
import { Select } from "@opencode/ui/select"
import { useQuery } from "@tanstack/solid-query"
import { TextInput } from "@opencode/ui/text-input"
import { nativePath, nativeSource, type NativePathMapping } from "@opencode/util/native-path"
import { useLanguage } from "@/runtime/i18n/language"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"
import { SettingsList } from "@/settings/list"
import { SettingsRow } from "@/settings/row"

export function NativePathsSettings(props: { server: ServerConnection.Any; action?: string }) {
  const supported = useNativePathsSupported()

  return (
    <Show when={supported()}>
      <ComputerSettings server={props.server} action={props.action} />
    </Show>
  )
}

function ComputerSettings(props: { server: ServerConnection.Any; action?: string }) {
  const language = useLanguage()
  const registry = useServers()
  const settings = registry.nativePaths
  const key = () => ServerConnection.key(props.server)

  const global = useGlobal()
  const sdk = () => global.serverCtx(key())?.sdk
  const { query, change } = useServerSwitches(sdk)
  const permission = () => query.isSuccess && query.data.switches.find((item) => item.key === "native_paths")

  const local = () => {
    const server = settings.localServer()

    return !!server && ServerConnection.key(server) === key()
  }

  const sourceKey = (value: string) => {
    const path = nativeSource(value)

    return path && `${path.machine}:${path.windows ? path.path.toLowerCase() : path.path}`
  }

  const unique = (value: string, skip?: number) =>
    settings.mappings(key()).every((item, index) => index === skip || sourceKey(item.source) !== sourceKey(value))

  return (
    <section class="settings-section" aria-label={language.t("nativePaths.title")}>
      <h3 class="settings-section-title">{language.t("nativePaths.title")}</h3>
      <Show
        when={permission()}
        fallback={
          <Show when={query.isError}>
            <p>{language.t("nativePaths.disconnected")}</p>
          </Show>
        }
      >
        {(item) => (
          <SettingsList>
            <SettingsRow
              title={language.t("nativePaths.server.title")}
              description={language.t("nativePaths.server.description")}
            >
              <Switch
                hideLabel
                data-action={props.action ?? "settings-native-server"}
                checked={item().enabled}
                disabled={!item().writable || change.isPending}
                onChange={(enabled) => {
                  const server = sdk()
                  const data = query.data

                  if (server && data)
                    change.mutate({ sdk: server, key: "native_paths", enabled, revision: data.revision })
                }}
              >
                {language.t("nativePaths.server.title")}
              </Switch>
            </SettingsRow>
          </SettingsList>
        )}
      </Show>
      <Show
        when={settings.enabled()}
        fallback={<p class="text-12-regular text-v2-text-text-muted">{language.t("nativePaths.menu.disabled")}</p>}
      >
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
        <Show when={local()}>
          <LocalMachine server={key()} />
        </Show>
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
      </Show>
    </section>
  )
}

function LocalMachine(props: { server: ServerConnection.Key }) {
  const registry = useServers()
  const global = useGlobal()
  const language = useLanguage()

  const machines = useQuery(() => ({
    queryKey: [props.server, "native-path-machines"],
    queryFn: ({ signal }) => {
      const context = global.serverCtx(props.server)

      if (!context) throw new Error(language.t("nativePaths.disconnected"))

      return context.sdk.api.experimental.machine.list({ signal })
    },
    retry: false,
  }))

  const options = () => [
    ...new Set(["local", ...(machines.data?.map((item) => item.id) ?? []), registry.nativePaths.localMachine()]),
  ]

  const label = (machine: string) => {
    if (machine === "local") return language.t("nativePaths.machine.server")
    const status = machines.data?.find((item) => item.id === machine)?.status.type

    return status === "online" ? machine : `${machine} (${language.t("nativePaths.machine.offline")})`
  }

  return (
    <>
      <SettingsList>
        <SettingsRow
          title={language.t("nativePaths.machine.title")}
          description={language.t("nativePaths.machine.description")}
        >
          <Select
            aria-label={language.t("nativePaths.machine.title")}
            options={options()}
            current={registry.nativePaths.localMachine()}
            label={label}
            onSelect={(machine) => machine && registry.nativePaths.setLocalServer(props.server, machine)}
          />
        </SettingsRow>
      </SettingsList>
      <Show when={machines.isError}>
        <p class="text-12-regular text-v2-text-text-muted">{language.t("nativePaths.machine.unavailable")}</p>
      </Show>
    </>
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
  const sourceValid = () => !!nativeSource(draft.source) && props.unique(draft.source)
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
