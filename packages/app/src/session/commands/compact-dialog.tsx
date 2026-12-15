import { createSignal, Show } from "solid-js"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogHeader, DialogBody, DialogFooter, DialogTitleGroup } from "@opencode/ui/dialog"
import { Textarea } from "@opencode/ui/textarea"
import { useLanguage } from "@/runtime/i18n/language"

export function CompactDialog(props: {
  run: (focus?: string) => void
  summarize: (prompt: string) => Promise<{ text: string }>
}) {
  const language = useLanguage()
  const dialog = useDialog()
  const [focus, setFocus] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [summary, setSummary] = createSignal("")
  const [failed, setFailed] = createSignal(false)

  const summarize = async () => {
    setBusy(true)
    setFailed(false)
    setSummary("")

    try {
      const result = await props.summarize(focus().trim() || language.t("session.compact.request"))
      setSummary(result.text)
      setFailed(!result.text.trim())
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog size="normal">
      <DialogHeader>
        <DialogTitleGroup
          title={language.t("command.session.compact")}
          description={language.t("session.compact.help")}
        />
      </DialogHeader>
      <DialogBody>
        <div class="flex flex-col gap-3">
          <Textarea
            class="!w-full"
            rows={4}
            autofocus
            aria-label={language.t("session.compact.focus")}
            placeholder={language.t("session.compact.focus")}
            value={focus()}
            disabled={busy()}
            onInput={(e) => setFocus(e.currentTarget.value)}
          />
          <Show when={busy()}>
            <p role="status">{language.t("session.compact.busy")}</p>
          </Show>
          <Show when={failed()}>
            <p role="alert">{language.t("session.compact.error")}</p>
          </Show>
          <Show when={summary()}>
            <div role="status" class="max-h-56 overflow-auto whitespace-pre-wrap select-text">
              {summary()}
            </div>
          </Show>
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={() => dialog.close()}>
          {language.t("common.cancel")}
        </Button>
        <Button variant="neutral" disabled={busy()} onClick={summarize}>
          {language.t("session.compact.summarize")}
        </Button>
        <Button
          variant="contrast"
          disabled={busy()}
          onClick={() => {
            dialog.close()
            props.run(focus().trim() || undefined)
          }}
        >
          {language.t("command.session.compact")}
        </Button>
      </DialogFooter>
    </Dialog>
  )
}
