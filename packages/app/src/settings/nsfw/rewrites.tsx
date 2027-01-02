import { Button } from "@opencode/ui/button"
import { TextInput } from "@opencode/ui/text-input"
import { Nsfw } from "@opencode/util/nsfw"
import { createMemo, createSignal, For, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { ExternalLink } from "@/runtime/platform/external-link"
import { phrase } from "./corpus"
import { family, neutral } from "./presets"
import { useReview } from "./review"
import "./rewrites.css"

interface Editor {
  dictionary: string
  disabled: boolean
  onChange: (dictionary: string) => void
}

export function Rewrites(props: Editor) {
  const { t } = useLanguage()
  const [open, setOpen] = createSignal(false)
  const mild = createMemo(() => Nsfw.substitute(props.dictionary, neutral))
  const scenes = createMemo(() => Nsfw.substitute(props.dictionary, family))

  return (
    <section class="masking-fields">
      <h3 class="settings-section-title">{t("settings.nsfw.rewrites")}</h3>
      <p>{t("settings.nsfw.merge")}</p>
      <div class="masking-actions">
        <Button disabled={props.disabled || mild() === props.dictionary} onClick={() => props.onChange(mild())}>
          {t("settings.nsfw.neutral")}
        </Button>
        <Button disabled={props.disabled || scenes() === props.dictionary} onClick={() => props.onChange(scenes())}>
          {t("settings.nsfw.family")}
        </Button>
      </div>
      <p>{t("settings.nsfw.meaning")}</p>
      <p>
        <ExternalLink href="https://github.com/FrostCo/AdvancedProfanityFilter/discussions/269">
          {t("settings.nsfw.apf")}
        </ExternalLink>
        {" · "}
        <ExternalLink href="https://huggingface.co/datasets/s-nlp/paradetox">{t("settings.nsfw.para")}</ExternalLink>
        {" · "}
        <ExternalLink href="https://huggingface.co/datasets/Jaime-Choi/KoDetox">
          {t("settings.nsfw.koDetox")}
        </ExternalLink>{" "}
        {t("settings.nsfw.credits")}{" "}
        <ExternalLink href="https://creativecommons.org/licenses/by/4.0/">{t("settings.nsfw.license")}</ExternalLink>
      </p>
      <div class="masking-actions">
        <Button aria-expanded={open()} onClick={() => setOpen((value) => !value)}>
          {open() ? t("settings.nsfw.collapse") : t("settings.nsfw.review")}
        </Button>
      </div>
      <Show when={open()}>
        <Review {...props} />
      </Show>
    </section>
  )
}

function Review(props: Editor) {
  const language = useLanguage()
  const { t } = language
  const { data, dispatch, load } = useReview()
  let picker: HTMLInputElement | undefined

  return (
    <div class="masking-fields" aria-busy={data().busy}>
      <p>{t("settings.nsfw.remote")}</p>
      <div class="masking-actions">
        <Button disabled={data().busy} onClick={() => dispatch({ type: "local" })}>
          {t("settings.nsfw.builtIn")}
        </Button>
        <Button disabled={data().busy} onClick={() => void load({ source: "both" })}>
          {t("settings.nsfw.loadBoth")}
        </Button>
        <Button disabled={data().busy} onClick={() => void load({ source: "para" })}>
          {t("settings.nsfw.loadPara")}
        </Button>
        <Button disabled={data().busy} onClick={() => void load({ source: "ko" })}>
          {t("settings.nsfw.loadKo")}
        </Button>
        <Button disabled={data().busy} onClick={() => picker?.click()}>
          {t("settings.nsfw.import")}
        </Button>
        <input
          ref={picker}
          type="file"
          class="hidden"
          accept=".csv,.tsv,.json,.jsonl"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ""

            if (file) void load({ source: "file", file })
          }}
        />
      </div>
      <p>{t("settings.nsfw.file")}</p>
      <p>
        <ExternalLink href="https://huggingface.co/datasets/minkyeongjeon/kda-dataset">
          {t("settings.nsfw.kda")}
        </ExternalLink>
        {" · "}
        <ExternalLink href="https://forms.gle/WDECRuuH328jw93L6">{t("settings.nsfw.form")}</ExternalLink>
        {" · "}
        <ExternalLink href="https://huggingface.co/datasets/ssgyejin/KOTOX">{t("settings.nsfw.kotox")}</ExternalLink>
      </p>
      <p>{t("settings.nsfw.terms")}</p>
      <Show when={data().busy}>
        <span role="status">{t("common.loading")}</span>
      </Show>
      <Show when={data().error}>{(code) => <div role="alert">{t(`settings.nsfw.importError.${code()}`)}</div>}</Show>
      <Show when={data().results}>
        {(results) => (
          <>
            <label class="masking-field">
              {t("settings.nsfw.search")}
              <TextInput
                dir="auto"
                autocomplete="off"
                spellcheck={false}
                value={results().query}
                onInput={(event) => dispatch({ type: "search", query: event.currentTarget.value })}
              />
            </label>
            <p>{t("settings.nsfw.check")}</p>
            <span role="status">
              {language.plural("settings.nsfw.matches", results().count, {
                source: t(`settings.nsfw.catalog.${data().source ?? "local"}`),
              })}
            </span>
            <p>{t("settings.nsfw.bulkHint")}</p>
            <div class="masking-actions">
              <Button
                disabled={props.disabled || !results().count}
                onClick={() => props.onChange(Nsfw.substitute(props.dictionary, results().rows))}
              >
                {t("settings.nsfw.bulk")}
              </Button>
            </div>
            <ul class="rewrite-list">
              <For each={results().items}>
                {(row) => (
                  <li>
                    <Candidate {...props} pair={row} />
                    <Show when={phrase(row)}>{(part) => <Candidate {...props} pair={part()} fragment />}</Show>
                  </li>
                )}
              </For>
            </ul>
            <div class="masking-actions">
              <Button disabled={!results().previous} onClick={() => dispatch({ type: "page", step: -1 })}>
                {t("settings.nsfw.previous")}
              </Button>
              <Button disabled={!results().next} onClick={() => dispatch({ type: "page", step: 1 })}>
                {t("settings.nsfw.next")}
              </Button>
            </div>
          </>
        )}
      </Show>
    </div>
  )
}

function Candidate(props: Editor & { pair: Nsfw.Pair; fragment?: boolean }) {
  const { t } = useLanguage()
  const merged = createMemo(() => Nsfw.substitute(props.dictionary, [props.pair]))
  const defined = () => merged() === props.dictionary

  return (
    <div class="rewrite-candidate">
      <div dir="auto">
        <bdi>{props.pair.from}</bdi>
        {" → "}
        <bdi>{props.pair.to === "$&" ? t("settings.nsfw.keep") : props.pair.to}</bdi>
      </div>
      <Button size="small" disabled={props.disabled || defined()} onClick={() => props.onChange(merged())}>
        {defined()
          ? t("settings.nsfw.defined")
          : props.fragment
            ? t("settings.nsfw.addPhrase")
            : t("settings.nsfw.addPair")}
      </Button>
    </div>
  )
}
