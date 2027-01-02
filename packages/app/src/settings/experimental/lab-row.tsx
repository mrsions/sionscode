import { Badge } from "@opencode/ui/badge"
import { Switch } from "@opencode/ui/switch"
import { createUniqueId, Show, type JSX } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useSettings } from "@/settings/model"
import { SettingsRow, type SettingsRowProps } from "@/settings/row"
import { useFeedback } from "./feedback"
import { FeatureVote } from "./feature-vote"
import { LabPreview, type LabExample } from "./lab-preview"

type LabProps = Pick<SettingsRowProps, "nested" | "disabled"> & {
  origin: "opencode" | "sionscode" | "unknown"
  title: string
  description: string
  action: string
  feedbackKey?: string
  flagKey?: string
  example: LabExample | undefined
  checked: boolean
}

export function LabSwitch(props: LabProps & { onChange: (value: boolean) => void }) {
  return (
    <LabRow {...props}>
      <Switch
        data-action={props.action}
        hideLabel
        checked={props.checked}
        disabled={props.disabled}
        onChange={props.onChange}
      >
        {props.title}
      </Switch>
    </LabRow>
  )
}

export function LabRow(props: LabProps & { children: JSX.Element }) {
  const language = useLanguage()
  const settings = useSettings()
  const feedback = useFeedback()
  const key = () => props.feedbackKey ?? props.example
  const id = createUniqueId()
  const name = () => language.t(`settings.experimental.origin.${props.origin}`)

  return (
    <Show when={feedback.visible(key() ?? "", props.action)}>
      <SettingsRow
        description={props.description}
        nested={props.nested}
        disabled={props.flagKey ? undefined : props.disabled}
        labelledBy={settings.general.showLabOrigins() || settings.general.showLabPreviews() ? id : undefined}
        title={
          <>
            <span id={id} class="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span>{props.title}</span>
              <Show when={settings.general.showLabOrigins()}>
                <Badge
                  data-lab-origin={props.origin}
                  title={
                    props.origin === "unknown"
                      ? undefined
                      : language.t("settings.experimental.origin.label", { name: name() })
                  }
                >
                  <bdi>{name()}</bdi>
                </Badge>
              </Show>
            </span>
            <Show when={props.flagKey}>
              <code class="settings-lab-key" dir="ltr">
                {props.flagKey}
              </code>
            </Show>
          </>
        }
        footer={
          <>
            <Show when={key()} keyed>
              {(feature) => <FeatureVote feature={feature} title={props.title} />}
            </Show>
            <Show when={settings.general.showLabPreviews() && props.example} keyed>
              {(example) => <LabPreview example={example} checked={props.checked} />}
            </Show>
          </>
        }
      >
        {props.children}
      </SettingsRow>
    </Show>
  )
}
