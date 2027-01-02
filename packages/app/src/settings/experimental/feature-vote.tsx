import { Button } from "@opencode/ui/button"
import { Loader } from "@opencode/ui/loader"
import { RadioGroup, RadioItem } from "@opencode/ui/radio"
import { Switch } from "@opencode/ui/switch"
import { Textarea } from "@opencode/ui/textarea"
import { createMemo, For, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { useSettings } from "../model"
import { SettingsRow } from "../row"
import { dashboard, useFeedback } from "./feedback"
import { reasons } from "./feedback-machine"
import "./feature-vote.css"

export function FeedbackHeader(props: { labs?: boolean }) {
  const language = useLanguage()
  const settings = useSettings()
  const platform = usePlatform()
  const { current, dispatch, hasHidden } = useFeedback()

  return (
    <Show when={props.labs || settings.general.featureFeedback()}>
      <div class="feature-feedback">
        <Show when={props.labs}>
          <SettingsRow
            title={language.t("settings.feedback.title")}
            description={language.t("settings.feedback.description")}
          >
            <Switch
              data-action="settings-feature-feedback"
              hideLabel
              checked={settings.general.featureFeedback()}
              onChange={settings.general.setFeatureFeedback}
            >
              {language.t("settings.feedback.title")}
            </Switch>
          </SettingsRow>
        </Show>
        <Show when={settings.general.featureFeedback()}>
          <div class="feature-vote-actions">
            <Button size="small" variant="ghost-muted" flush="start" onClick={() => platform.openExternal(dashboard)}>
              {language.t("settings.feedback.results")}
            </Button>
            <Show when={current().loading}>
              <Loader />
            </Show>
            <Show when={current().unavailable}>
              <span role="status">{language.t("settings.feedback.offline")}</span>
              <Button size="small" onClick={() => dispatch({ type: "retry" })}>
                {language.t("common.retry")}
              </Button>
            </Show>
            <Show when={hasHidden()}>
              <Button
                size="small"
                variant="outline"
                aria-expanded={current().expanded}
                disabled={current().locked}
                onClick={() => dispatch({ type: "expand", value: !current().expanded })}
              >
                {language.t(current().expanded ? "settings.feedback.hide" : "settings.feedback.show")}
              </Button>
            </Show>
          </div>
        </Show>
      </div>
    </Show>
  )
}

export function FeatureVote(props: { feature: string; title: string }) {
  const language = useLanguage()
  const preferences = useSettings().feedback
  const { current, dispatch } = useFeedback()
  const item = createMemo(() => current().board?.get(props.feature))
  const choice = createMemo(() => preferences.choice(props.feature))

  const negative = createMemo(() => {
    const value = choice()

    if (!value || value === "like" || value === "clear") return

    return value
  })

  const message = createMemo(() => {
    const result = current().message

    if (result?.key === props.feature) return result.value
  })

  const survey = createMemo(() => {
    const draft = current().survey

    if (draft?.key === props.feature) return draft
  })

  let dislike: HTMLButtonElement | undefined

  const cancel = () => {
    dispatch({ type: "cancel" })
    dislike?.focus({ preventScroll: true })
  }

  return (
    <Show when={item()}>
      {(feature) => (
        <div
          class="feature-vote"
          role="group"
          aria-label={language.t("settings.feedback.group", { name: props.title })}
        >
          <div class="feature-vote-actions">
            <Button
              size="small"
              variant={choice() === "like" ? "contrast" : "outline"}
              aria-pressed={choice() === "like"}
              disabled={current().locked}
              onClick={() =>
                dispatch({ type: "vote", key: props.feature, choice: choice() === "like" ? "clear" : "like" })
              }
            >
              {language.t("settings.feedback.like")}
              <bdi>{feature().likes}</bdi>
            </Button>
            <Button
              ref={dislike}
              size="small"
              variant={negative() ? "contrast" : "outline"}
              aria-pressed={!!negative()}
              aria-expanded={!!survey()}
              disabled={current().locked}
              onClick={() => dispatch({ type: "survey", key: props.feature, choice: negative() })}
            >
              {language.t("settings.feedback.dislike")}
              <bdi>{feature().dislikes}</bdi>
            </Button>
            <Show when={negative()}>
              <Button
                size="small"
                variant="ghost-muted"
                disabled={current().locked}
                onClick={() => dispatch({ type: "vote", key: props.feature, choice: "clear" })}
              >
                {language.t("settings.feedback.clear")}
              </Button>
            </Show>
            <Show when={feature().status !== "option" && feature().status} keyed>
              {(status) => <span>{language.t(`settings.feedback.status.${status}`)}</span>}
            </Show>
            <Show when={current().pending === props.feature}>
              <Loader />
            </Show>
            <span role="status">
              <Show when={message()} keyed>
                {(value) => language.t(`settings.feedback.${value}`)}
              </Show>
            </span>
          </div>
          <Show when={survey()}>
            {(draft) => (
              <form
                class="feature-survey"
                onKeyDown={(event) => {
                  if (event.isComposing || event.key !== "Escape") return
                  event.preventDefault()

                  if (!current().saving) cancel()
                }}
                onSubmit={(event) => {
                  event.preventDefault()
                  dispatch({ type: "submit" })
                }}
              >
                <RadioGroup
                  label={language.t("settings.feedback.question")}
                  value={draft().choice}
                  disabled={current().saving}
                  onChange={(value) => {
                    const reason = reasons.find((choice) => choice === value)

                    if (reason) dispatch({ type: "reason", choice: reason })
                  }}
                >
                  <For each={reasons}>
                    {(reason) => <RadioItem value={reason} label={language.t(`settings.feedback.reason.${reason}`)} />}
                  </For>
                </RadioGroup>
                <label class="feature-survey-note">
                  {language.t(draft().choice === "other" ? "settings.feedback.required" : "settings.feedback.note")}
                  <Textarea
                    value={draft().note}
                    maxLength={500}
                    required={draft().choice === "other"}
                    disabled={current().saving}
                    onInput={(event) => dispatch({ type: "note", note: event.currentTarget.value })}
                  />
                </label>
                <p>{language.t(negative() ? "settings.feedback.replace" : "settings.feedback.private")}</p>
                <div class="feature-vote-actions">
                  <Button size="small" variant="contrast" type="submit" disabled={!current().canSubmit}>
                    {language.t("common.submit")}
                  </Button>
                  <Button size="small" variant="ghost-muted" disabled={current().saving} onClick={cancel}>
                    {language.t("common.cancel")}
                  </Button>
                </div>
              </form>
            )}
          </Show>
        </div>
      )}
    </Show>
  )
}
