import { RestrictToVerticalAxis } from "@dnd-kit/abstract/modifiers"
import { Feedback, PointerActivationConstraints } from "@dnd-kit/dom"
import { DragDropProvider, PointerSensor } from "@dnd-kit/solid"
import { isSortable, useSortable } from "@dnd-kit/solid/sortable"
import { For, type JSX } from "solid-js"
import { arrayMove } from "@/runtime/array-move"
import { useLanguage } from "@/runtime/i18n/language"

function OrderRow(props: { id: string; index: number; label: string; disabled: boolean; children: JSX.Element }) {
  const language = useLanguage()

  const sortable = useSortable({
    get id() {
      return props.id
    },
    get index() {
      return props.index
    },
    get disabled() {
      return props.disabled
    },
  })

  return (
    <li ref={sortable.ref} data-fallback-id={props.id}>
      <button
        type="button"
        ref={sortable.handleRef}
        class="settings-fallback-handle"
        disabled={props.disabled}
        aria-label={language.t("settings.fallback.reorder", { name: props.label })}
      >
        <svg viewBox="0 0 10 16" width="10" height="16" aria-hidden="true" fill="currentColor">
          <For each={[3, 8, 13]}>
            {(cy) => (
              <>
                <circle cx="2.5" cy={cy} r="1.25" />
                <circle cx="7.5" cy={cy} r="1.25" />
              </>
            )}
          </For>
        </svg>
      </button>
      <span class="settings-fallback-number" aria-hidden="true">
        {props.index + 1}
      </span>
      {props.children}
    </li>
  )
}

/** Only the grip starts a drag. Pointer, touch and keyboard share the sortable's commit/cancel path. */
export function FallbackOrder(props: {
  ids: readonly string[]
  label: (id: string) => string
  busy: boolean
  change: (ids: string[]) => void
  children: (id: string) => JSX.Element
}) {
  return (
    <DragDropProvider
      sensors={(defaults) => [
        ...defaults.filter((sensor) => sensor !== PointerSensor),
        PointerSensor.configure({ activationConstraints: [new PointerActivationConstraints.Distance({ value: 4 })] }),
      ]}
      modifiers={[RestrictToVerticalAxis]}
      plugins={(defaults) => [
        ...defaults.filter((plugin) => plugin !== Feedback),
        Feedback.configure({ dropAnimation: null }),
      ]}
      onDragEnd={(event) => {
        const source = event.operation.source

        if (event.canceled || props.busy || !isSortable(source) || source.initialIndex === source.index) return

        if (props.ids[source.initialIndex] !== source.id || !props.ids[source.index]) return
        props.change(arrayMove([...props.ids], source.initialIndex, source.index))
      }}
    >
      <ol class="settings-fallback-order">
        <For each={props.ids}>
          {(id, index) => (
            <OrderRow id={id} index={index()} label={props.label(id)} disabled={props.busy || props.ids.length < 2}>
              {props.children(id)}
            </OrderRow>
          )}
        </For>
      </ol>
    </DragDropProvider>
  )
}
