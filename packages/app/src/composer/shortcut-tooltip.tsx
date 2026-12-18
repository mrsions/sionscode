import { Keybind } from "@opencode/ui/keybind"
import { Tooltip } from "@opencode/ui/tooltip"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import { createSignal, onCleanup, type ParentProps } from "solid-js"

export function ComposerShortcutTooltip(props: ParentProps<{ title: string; keybind?: string[]; inactive?: boolean }>) {
  const [form, setForm] = createSignal<Element>()
  const [height, setHeight] = createSignal<number>()

  // Align with the control horizontally, but keep both placements outside the draft.
  function anchor(trigger?: HTMLElement) {
    const composer = trigger?.closest('[data-component="composer"]')

    if (!trigger || !composer) return
    setForm(composer)

    const { x, width } = trigger.getBoundingClientRect()
    const bounds = composer.getBoundingClientRect()

    return { x, y: bounds.y, width, height: height() ?? bounds.height }
  }

  function Shortcut() {
    // A docked draft can grow upwards without moving the hovered button.
    // Observe it only while the shortcut is visible.
    createResizeObserver(form, (rect) => setHeight(rect.height))
    onCleanup(() => setHeight(undefined))

    return (
      <>
        {props.title}
        <Keybind keys={props.keybind ?? []} variant="neutral" />
      </>
    )
  }

  return (
    <Tooltip inactive={props.inactive} placement="top" getAnchorRect={anchor} value={<Shortcut />}>
      {props.children}
    </Tooltip>
  )
}
