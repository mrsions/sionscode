import { Button } from "@opencode/ui/button"
import { Switch } from "@opencode/ui/switch"
import { TextInput } from "@opencode/ui/text-input"
import { Textarea } from "@opencode/ui/textarea"
import { Nsfw } from "@opencode/util/nsfw"
import { english, korean } from "@opencode/util/nsfw-words"
import { createMemo, createSignal, Show, type JSX } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { ExternalLink } from "@/runtime/platform/external-link"
import { Rewrites } from "./rewrites"
import { useNsfw } from "./state"
import "../masking/settings.css"

export function SettingsNsfw(props: { headerAction?: JSX.Element }) {
  const language = useLanguage()
  const { t } = language
  const { data, edit, run } = useNsfw()
  const [visible, setVisible] = createSignal(false)
  const [sample, setSample] = createSignal("")
  const dictionary = createMemo(() => data().value?.dictionary ?? "")
  const withKorean = createMemo(() => Nsfw.append(dictionary(), korean))
  const withEnglish = createMemo(() => Nsfw.append(dictionary(), english))

  const compiled = createMemo(() => {
    const value = data().value

    return value && Nsfw.compile(value)
  })

  const valid = createMemo(() => {
    const result = compiled()

    return result && "filter" in result ? result : undefined
  })

  const error = () => {
    if (data().error === "conflict") return t("settings.nsfw.error.conflict")

    if (data().error) return t("common.requestFailed")
    const result = compiled()

    if (!result || !("error" in result)) return

    switch (result.error) {
      case "duplicate":
      case "entry":
      case "regex":
        return t(`settings.nsfw.error.${result.error}`, { line: result.line })
      default:
        return t(`settings.nsfw.error.${result.error}`)
    }
  }

  return (
    <>
      <div class="settings-tab-header">
        <div class="settings-tab-header-row">
          <h2 class="settings-tab-title">{t("settings.nsfw.title")}</h2>
          <div class="settings-tab-header-actions">{props.headerAction}</div>
        </div>
      </div>
      <div class="settings-tab-body settings-tab-body--sectioned settings-masking" aria-busy={data().busy}>
        <Show
          when={data().value}
          fallback={
            <Show when={data().error} fallback={t("common.loading")}>
              <div role="alert">{error()}</div>
              <Button onClick={() => void run("load")}>{t("common.retry")}</Button>
            </Show>
          }
        >
          {(value) => (
            <>
              <section class="masking-fields">
                <p>{t("settings.nsfw.description")}</p>
                <div class="masking-actions">
                  <Switch disabled={data().busy} checked={value().requests} onChange={(requests) => edit({ requests })}>
                    {t("settings.nsfw.requests")}
                  </Switch>
                  <Switch disabled={data().busy} checked={value().replies} onChange={(replies) => edit({ replies })}>
                    {t("settings.nsfw.replies")}
                  </Switch>
                </div>
                <p>{t("settings.nsfw.scope")}</p>
                <Switch
                  disabled={data().busy}
                  checked={value().wholeBlock}
                  onChange={(wholeBlock) => edit({ wholeBlock })}
                >
                  {t("settings.nsfw.wholeBlock")}
                </Switch>
                <Show when={value().wholeBlock}>
                  <p>{t("settings.nsfw.blockHint")}</p>
                </Show>
                <Show when={value().requests && !value().wholeBlock}>
                  <Switch
                    disabled={data().busy}
                    checked={value().numbered ?? false}
                    onChange={(numbered) => edit({ numbered })}
                  >
                    {t("settings.masking.numbered")}
                  </Switch>
                  <p>{t("settings.nsfw.numberedHint")}</p>
                  <Switch
                    disabled={data().busy}
                    checked={value().secretAliases ?? false}
                    onChange={(secretAliases) => edit({ secretAliases })}
                  >
                    {t("settings.nsfw.secretAliases")}
                  </Switch>
                  <p>{t("settings.nsfw.secretHint")}</p>
                </Show>
                <label class="masking-field">
                  {t("settings.nsfw.replacement")}
                  <TextInput
                    dir="auto"
                    autocomplete="off"
                    maxLength={64}
                    disabled={data().busy}
                    value={value().replacement}
                    onInput={(e) => edit({ replacement: e.currentTarget.value })}
                  />
                </label>
              </section>
              <section class="masking-fields">
                <h3 class="settings-section-title">{t("settings.nsfw.media")}</h3>
                <p>{t("settings.nsfw.mediaScope")}</p>
                <div class="masking-actions">
                  <Switch
                    disabled={data().busy}
                    checked={value().mosaicImages ?? false}
                    onChange={(mosaicImages) => edit({ mosaicImages })}
                  >
                    {t("settings.nsfw.mosaicImages")}
                  </Switch>
                  <Switch
                    disabled={data().busy}
                    checked={value().mosaicVideos ?? false}
                    onChange={(mosaicVideos) => edit({ mosaicVideos })}
                  >
                    {t("settings.nsfw.mosaicVideos")}
                  </Switch>
                </div>
                <Show when={value().mosaicImages || value().mosaicVideos}>
                  <Switch
                    disabled={data().busy}
                    checked={value().mosaicAll ?? false}
                    onChange={(mosaicAll) => edit({ mosaicAll })}
                  >
                    {t("settings.nsfw.mosaicAll")}
                  </Switch>
                  <p>{value().mosaicAll ? t("settings.nsfw.fullHint") : t("settings.nsfw.autoHint")}</p>
                  <p>{t("settings.nsfw.mediaSetup")}</p>
                </Show>
              </section>
              <section class="masking-fields">
                <div class="masking-actions">
                  <h3 class="settings-section-title">{t("settings.nsfw.dictionary")}</h3>
                  <Show when={valid()}>
                    {(result) => <span>{language.plural("settings.nsfw.count", result().count)}</span>}
                  </Show>
                  <Button
                    size="small"
                    variant="ghost-muted"
                    aria-expanded={visible()}
                    onClick={() => setVisible((v) => !v)}
                  >
                    {visible() ? t("settings.nsfw.hide") : t("settings.nsfw.show")}
                  </Button>
                </div>
                <Show when={visible()}>
                  <p>{t("settings.nsfw.help")}</p>
                  <p>{t("settings.nsfw.syntax")}</p>
                  <Textarea
                    aria-label={t("settings.nsfw.dictionary")}
                    data-scrollable
                    dir="auto"
                    rows={9}
                    autocomplete="off"
                    spellcheck={false}
                    disabled={data().busy}
                    value={dictionary()}
                    onInput={(e) => edit({ dictionary: e.currentTarget.value })}
                  />
                </Show>
                <p>{t("settings.nsfw.presets")}</p>
                <div class="masking-actions">
                  <Button
                    disabled={data().busy || withKorean() === dictionary()}
                    onClick={() => edit({ dictionary: withKorean() })}
                  >
                    {t("settings.nsfw.ko")}
                  </Button>
                  <Button
                    disabled={data().busy || withEnglish() === dictionary()}
                    onClick={() => edit({ dictionary: withEnglish() })}
                  >
                    {t("settings.nsfw.en")}
                  </Button>
                </div>
                <p>
                  {t("settings.nsfw.attribution")}{" "}
                  <ExternalLink href="https://github.com/LDNOOBW/List-of-Dirty-Naughty-Obscene-and-Otherwise-Bad-Words/tree/5faf2ba42d7b1c0977169ec3611df25a3c08eb13">
                    {t("settings.nsfw.source")}
                  </ExternalLink>
                  {" · "}
                  <ExternalLink href="https://creativecommons.org/licenses/by/4.0/">
                    {t("settings.nsfw.license")}
                  </ExternalLink>
                </p>
              </section>
              <Rewrites
                dictionary={dictionary()}
                disabled={data().busy}
                onChange={(dictionary) => edit({ dictionary })}
              />
              <section class="masking-fields">
                <h3 class="settings-section-title">{t("settings.nsfw.preview")}</h3>
                <p>{t("settings.nsfw.local")}</p>
                <label class="masking-field">
                  {t("settings.masking.sample")}
                  <TextInput
                    dir="auto"
                    autocomplete="off"
                    spellcheck={false}
                    maxLength={16384}
                    value={sample()}
                    onInput={(e) => setSample(e.currentTarget.value)}
                  />
                </label>
                <Show when={sample() ? valid() : undefined}>
                  {(result) => (
                    <code dir="auto" role="status">
                      {Nsfw.preview(result().filter, sample())}
                    </code>
                  )}
                </Show>
              </section>
              <Show when={error()}>{(message) => <div role="alert">{message()}</div>}</Show>
              <div class="masking-actions">
                <Button disabled={!data().canSave || !valid()} onClick={() => void run("save")}>
                  {t("common.save")}
                </Button>
                <Show when={data().saved}>
                  <span role="status">{t("settings.masking.saved")}</span>
                </Show>
                <Show when={data().dirty}>
                  <Button variant="ghost-muted" disabled={data().busy} onClick={() => void run("load")}>
                    {t("settings.masking.discard")}
                  </Button>
                </Show>
              </div>
            </>
          )}
        </Show>
      </div>
    </>
  )
}
