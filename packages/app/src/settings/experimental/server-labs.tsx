import { useServerSwitches } from "../configuration/server-switches"
import { ConfigFlag } from "@opencode/schema/config/flag"
import { createMemo, For, Show, type JSX } from "solid-js"
import type { ServerSDK } from "@/runtime/server/client"
import { useLanguage } from "@/runtime/i18n/language"
import { SettingsList } from "@/settings/list"
import { LabSwitch } from "./lab-row"
import { configurationLabel, configurationDescription } from "@/settings/configuration/labels"
import { SettingsServerSwitcher } from "@/settings/servers/switcher"
import { labGroups, labTarget, serverLabGroup, type LabGroup } from "./groups"

function knownFlag(key: string): key is ConfigFlag.Key {
  // A connected server may advertise flags this browser build has never seen.
  return Object.hasOwn(ConfigFlag.registry, key)
}

function serverLab(key: string) {
  if (!knownFlag(key) || key === "native_paths") return { origin: "unknown", example: undefined } as const

  return { origin: Object.hasOwn(ConfigFlag.sionscode, key) ? "sionscode" : "opencode", example: key } as const
}

function LabScope(props: { scope: "client" | "local" | "server"; children: JSX.Element }) {
  const language = useLanguage()
  const title = () => language.t(`settings.experimental.scope.${props.scope}`)

  return (
    <div class="settings-lab-scope" role="group" aria-label={title()}>
      <h4 class="text-11-regular text-v2-text-text-muted">{title()}</h4>
      <SettingsList>{props.children}</SettingsList>
    </div>
  )
}

export function LabGroups(props: {
  sdk?: ServerSDK
  recommended?: boolean
  controls: Partial<Record<LabGroup, JSX.Element>>
  localTools?: JSX.Element
}) {
  const language = useLanguage()
  const { query, change } = useServerSwitches(() => props.sdk)

  const switches = createMemo(() =>
    query.isSuccess
      ? query.data.switches.filter(
          (item) =>
            item.key !== "native_paths" &&
            (!props.recommended ||
              serverLabGroup(item.key) === "codemode" ||
              item.key === "action_memory" ||
              (knownFlag(item.key) && ConfigFlag.defaultOn.has(item.key))),
        )
      : [],
  )

  const visible = createMemo(() =>
    labGroups.filter(
      (group) =>
        props.controls[group] ||
        (group === "tools" && props.localTools) ||
        switches().some((item) => serverLabGroup(item.key) === group),
    ),
  )

  return (
    <div class="settings-section-stack">
      <SettingsServerSwitcher />
      <Show when={query.isError}>
        <p>{language.t("settings.experimental.serverLabsUnavailable")}</p>
      </Show>
      <For each={visible()}>
        {(group) => {
          const items = createMemo(() => switches().filter((item) => serverLabGroup(item.key) === group))
          const title = () => language.t(`settings.experimental.group.${group}`)

          return (
            <section class="settings-section" aria-label={title()} data-focus-scope>
              <h3 class="settings-section-title">{title()}</h3>
              <Show when={props.controls[group]}>
                <LabScope scope="client">{props.controls[group]}</LabScope>
              </Show>
              <Show when={group === "tools" && props.localTools}>
                {(tools) => <LabScope scope="local">{tools()}</LabScope>}
              </Show>
              <Show when={items().length}>
                <LabScope scope="server">
                  <For each={items()}>
                    {(item) => (
                      <LabSwitch
                        {...serverLab(item.key)}
                        flagKey={item.key}
                        title={configurationLabel(language.t, `experimental.${item.key}`, item.key)}
                        description={configurationDescription(language.t, item.description)}
                        action={labTarget(item.key)}
                        checked={item.enabled}
                        disabled={!item.writable || change.isPending}
                        onChange={(enabled) => {
                          const data = query.data
                          const sdk = props.sdk

                          if (data && sdk) change.mutate({ sdk, key: item.key, enabled, revision: data.revision })
                        }}
                      />
                    )}
                  </For>
                </LabScope>
              </Show>
            </section>
          )
        }}
      </For>
    </div>
  )
}
