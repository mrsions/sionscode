import { Button } from "@opencode/ui/button"
import { Switch } from "@opencode/ui/switch"
import { TextInput } from "@opencode/ui/text-input"
import { createMemo, For, Show, type JSX } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useMasking } from "./state"
import "./settings.css"

export function SettingsMasking(props: { headerAction?: JSX.Element }) {
  const { t } = useLanguage()
  const model = useMasking()
  const data = model.data
  const ids = createMemo(() => data().rules.map((rule) => rule.id))

  const error = () => {
    switch (data().error) {
      case "conflict":
        return t("settings.masking.error.conflict")
      case "rule":
        return t("settings.masking.error.rule")
      case "capture":
        return t("settings.masking.error.capture")
      case "collision":
        return t("settings.masking.error.collision")
      case "pattern":
        return t("settings.masking.error.pattern")
      case "limit":
        return t("settings.masking.error.limit")
      default:
        return t("common.requestFailed")
    }
  }

  const add = () => {
    const id = model.add(t("settings.masking.defaultName", { index: ids().length + 1 }))
    document.getElementById(`masking-name-${id}`)?.focus()
  }

  return (
    <>
      <div class="settings-tab-header">
        <div class="settings-tab-header-row">
          <h2 class="settings-tab-title">{t("settings.masking.title")}</h2>
          <div class="settings-tab-header-actions">{props.headerAction}</div>
        </div>
      </div>
      <div class="settings-tab-body settings-tab-body--sectioned settings-masking" aria-busy={data().busy}>
        <Show
          when={data().draft}
          fallback={
            <Show when={data().error} fallback={t("common.loading")}>
              <div role="alert">{error()}</div>
              <Button onClick={() => void model.run("load")}>{t("common.retry")}</Button>
            </Show>
          }
        >
          <div class="masking-fields">
            <p>{t("settings.masking.description")}</p>
            <p>{t("settings.masking.storage")}</p>
            <p>{t("settings.masking.priority")}</p>
          </div>
          <For each={ids()}>
            {(id, index) => (
              <Show when={data().rules.find((rule) => rule.id === id)}>
                {(rule) => (
                  <section data-component="settings-list" class="masking-fields" aria-label={rule().name}>
                    <div class="masking-actions">
                      <strong dir="auto">{rule().name}</strong>
                      <Switch
                        disabled={data().busy}
                        checked={rule().enabled}
                        onChange={(enabled) => model.change(id, { enabled })}
                      >
                        {t("settings.masking.enabled")}
                      </Switch>
                    </div>
                    <label class="masking-field">
                      {t("settings.masking.name")}
                      <TextInput
                        id={`masking-name-${id}`}
                        dir="auto"
                        autocomplete="off"
                        maxLength={100}
                        value={rule().name}
                        disabled={data().busy}
                        onInput={(e) => model.change(id, { name: e.currentTarget.value })}
                      />
                    </label>
                    <div class="masking-actions">
                      <Switch
                        disabled={data().busy}
                        checked={rule().mode === "regex"}
                        onChange={(regex) => model.change(id, { mode: regex ? "regex" : "literal" })}
                      >
                        {t("settings.masking.regex")}
                      </Switch>
                      <Switch
                        disabled={data().busy}
                        checked={!rule().ignoreCase}
                        onChange={(value) => model.change(id, { ignoreCase: !value })}
                      >
                        {t("settings.masking.case")}
                      </Switch>
                    </div>
                    <div class="masking-pair">
                      <label class="masking-field">
                        {t(rule().mode === "regex" ? "settings.masking.pattern" : "settings.masking.original")}
                        <TextInput
                          dir="ltr"
                          type={rule().mode === "regex" ? "text" : "password"}
                          autocomplete="new-password"
                          spellcheck={false}
                          maxLength={4096}
                          disabled={data().busy}
                          placeholder={rule().pattern === undefined ? t("settings.masking.keep") : undefined}
                          value={rule().pattern ?? ""}
                          onInput={(e) => model.change(id, { pattern: e.currentTarget.value || undefined })}
                        />
                      </label>
                      <label class="masking-field">
                        {t("settings.masking.replacement")}
                        <TextInput
                          dir="ltr"
                          autocomplete="off"
                          spellcheck={false}
                          maxLength={2048}
                          disabled={data().busy}
                          placeholder={t("settings.masking.automatic")}
                          value={rule().replacement}
                          onInput={(e) => model.change(id, { replacement: e.currentTarget.value })}
                        />
                      </label>
                    </div>
                    <Show when={rule().replacement}>
                      <Switch
                        disabled={data().busy}
                        checked={rule().numbered ?? false}
                        onChange={(numbered) => model.change(id, { numbered })}
                      >
                        {t("settings.masking.numbered")}
                      </Switch>
                      <p>{t("settings.masking.numberedHint")}</p>
                    </Show>
                    <Show when={rule().mode === "regex"} fallback={<p>{t("settings.masking.literalExample")}</p>}>
                      <p>{t("settings.masking.capture")}</p>
                      <code dir="ltr">{String.raw`([a-z]+\.)?naver\.com → $1test.com`}</code>
                    </Show>
                    <div class="masking-actions">
                      <Button
                        size="small"
                        variant="ghost-muted"
                        disabled={data().busy || !index()}
                        onClick={() => model.move(index(), -1)}
                      >
                        {t("settings.masking.up")}
                      </Button>
                      <Button
                        size="small"
                        variant="ghost-muted"
                        disabled={data().busy || index() === ids().length - 1}
                        onClick={() => model.move(index(), 1)}
                      >
                        {t("settings.masking.down")}
                      </Button>
                      <Button
                        size="small"
                        variant="ghost-muted"
                        disabled={data().busy}
                        onClick={() => model.remove(id)}
                      >
                        {t("common.delete")}
                      </Button>
                    </div>
                  </section>
                )}
              </Show>
            )}
          </For>
          <div class="masking-actions">
            <Button disabled={data().busy || ids().length >= 64} onClick={add}>
              {t("settings.masking.add")}
            </Button>
            <Button disabled={!data().canSave} onClick={() => void model.run("save")}>
              {t("common.save")}
            </Button>
            <Show when={data().saved}>
              <span role="status">{t("settings.masking.saved")}</span>
            </Show>
            <Show when={data().draft?.dirty}>
              <Button variant="ghost-muted" disabled={data().busy} onClick={() => void model.run("load")}>
                {t("settings.masking.discard")}
              </Button>
            </Show>
          </div>
          <Show when={data().error}>
            <div role="alert">{error()}</div>
          </Show>
          <section class="masking-fields">
            <h3 class="settings-section-title">{t("settings.masking.preview")}</h3>
            <p>{t("settings.masking.previewHint")}</p>
            <label class="masking-field">
              {t("settings.masking.sample")}
              <TextInput
                dir="auto"
                autocomplete="off"
                spellcheck={false}
                maxLength={16384}
                disabled={data().busy}
                value={data().draft?.sample ?? ""}
                onInput={(e) => model.sample(e.currentTarget.value)}
              />
            </label>
            <div class="masking-actions">
              <Button disabled={!data().canPreview} onClick={() => void model.run("preview")}>
                {t("settings.masking.test")}
              </Button>
            </div>
            <Show when={data().masked !== undefined}>
              <div class="masking-fields" role="status">
                <span>{t("settings.masking.output")}</span>
                <code dir="auto">{data().masked}</code>
                <span>{t("settings.masking.restored")}</span>
              </div>
            </Show>
          </section>
        </Show>
      </div>
    </>
  )
}
