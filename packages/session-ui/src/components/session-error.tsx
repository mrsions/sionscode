import { createMemo, Show } from "solid-js"
import { Card } from "@opencode/ui/card"
import { useI18n } from "@opencode/ui/context/i18n"
import { dict } from "@opencode/ui/i18n/en"
import { Icon } from "@opencode/ui/icon"
import { LinkedText } from "./linked-text"

export function SessionErrorMessage(props: { message: string; links?: boolean }) {
  const i18n = useI18n()

  const content = createMemo(() => {
    if (props.message === dict["ui.sessionTurn.error.modelMasking"]) {
      return { detail: i18n.tDynamic("ui.sessionTurn.error.modelMasking", props.message) }
    }

    if (props.message === dict["ui.sessionTurn.error.nsfwFilter"]) {
      return { detail: i18n.tDynamic("ui.sessionTurn.error.nsfwFilter", props.message) }
    }

    if (props.message === dict["ui.sessionTurn.error.nsfwMedia"]) {
      return { detail: i18n.tDynamic("ui.sessionTurn.error.nsfwMedia", props.message) }
    }

    // Only a colon before the first URL ends a title, so a scheme or port never splits a URL.
    const url = props.message.search(/https?:\/\//)
    const separator = props.message.slice(0, url === -1 ? undefined : url).indexOf(":")

    if (separator === -1) return { detail: props.message }

    return {
      title: props.message.slice(0, separator + 1),
      detail: props.message.slice(separator + 1),
    }
  })

  return (
    <>
      <Show when={content().title}>{(title) => <strong class="font-[530]">{title()}</strong>}</Show>
      <Show when={props.links} fallback={content().detail}>
        <LinkedText text={content().detail} />
      </Show>
    </>
  )
}

export function SessionError(props: { message: string }) {
  return (
    <Card variant="error" class="error-card" data-kind="session-error-card">
      <div class="flex w-full min-w-0 items-start gap-2">
        <Icon name="outline-hexagonal-warning" class="shrink-0 text-v2-state-fg-danger" />
        <div class="min-w-0">
          <SessionErrorMessage message={props.message} links />
        </div>
      </div>
    </Card>
  )
}
