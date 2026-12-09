import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { TextInput } from "@opencode/ui/text-input"
import { createMemo, createUniqueId, For, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"
import { FallbackOrder } from "./order"

export function GroupEditor(props: {
  title: string
  initial: { name: string; members: readonly string[] }
  available: readonly string[]
  label: (id: string) => string
  busy: boolean
  save: (name: string, members: string[]) => Promise<boolean>
}) {
  const language = useLanguage()
  const dialog = useDialog()
  const field = createUniqueId()

  const [draft, setDraft] = createStore(
    untrack(() => ({
      name: props.initial.name,
      members: [...props.initial.members],
      search: "",
    })),
  )

  const choices = createMemo(() =>
    props.available.filter(
      (id) => !draft.members.includes(id) && props.label(id).toLowerCase().includes(draft.search.trim().toLowerCase()),
    ),
  )

  const enabled = () => !props.busy && !dialog.closing && draft.name.trim().length > 0 && draft.members.length >= 2

  const submit = async () => {
    if (enabled() && (await props.save(draft.name.trim(), [...draft.members]))) dialog.close()
  }

  return (
    <Dialog size="tall" fit>
      <DialogHeader>
        <DialogTitleGroup title={props.title} description={language.t("settings.fallback.group.help")} />
      </DialogHeader>
      <DialogBody>
        <div class="settings-fallback-dialog-scroll settings-fallback-editor">
          <label for={field}>{language.t("settings.fallback.group.name")}</label>
          <TextInput
            id={field}
            value={draft.name}
            maxLength={200}
            autofocus
            onInput={(e) => setDraft("name", e.currentTarget.value)}
          />
          <h3>{language.t("settings.fallback.group.routes")}</h3>
          <FallbackOrder
            ids={draft.members}
            label={props.label}
            busy={props.busy}
            change={(ids) => setDraft("members", ids)}
          >
            {(id) => (
              <>
                <span class="settings-fallback-name" dir="auto">
                  {props.label(id)}
                </span>
                <Button
                  size="small"
                  variant="ghost-muted"
                  aria-label={language.t("settings.fallback.group.drop", { name: props.label(id) })}
                  onClick={() => setDraft("members", (items) => items.filter((item) => item !== id))}
                >
                  {language.t("dialog.provider.accounts.remove")}
                </Button>
              </>
            )}
          </FallbackOrder>
          <label for={`${field}-search`}>{language.t("settings.fallback.group.available")}</label>
          <TextInput
            id={`${field}-search`}
            type="search"
            value={draft.search}
            placeholder={language.t("settings.fallback.group.search")}
            onInput={(e) => setDraft("search", e.currentTarget.value)}
          />
          <div class="settings-fallback-choices">
            <For each={choices()} fallback={<small>{language.t("settings.fallback.group.noMatches")}</small>}>
              {(id) => (
                <Button
                  variant="ghost-muted"
                  size="small"
                  icon="plus"
                  aria-label={language.t("settings.fallback.group.add", { name: props.label(id) })}
                  onClick={() => setDraft("members", (items) => [...items, id])}
                >
                  {props.label(id)}
                </Button>
              )}
            </For>
          </div>
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={() => dialog.close()}>
          {language.t("common.cancel")}
        </Button>
        <Button variant="contrast" disabled={!enabled()} onClick={() => void submit()}>
          {language.t("common.save")}
        </Button>
      </DialogFooter>
    </Dialog>
  )
}
