import { createSignal, For, Show, type JSX } from "solid-js"
import { Button } from "@opencode/ui/button"
import { usePlugin } from "@opencode/plugin/gui"

export function UsageGroup<T>(props: {
  label: string
  total?: string
  items: readonly T[]
  initiallyOpen?: boolean
  children: (item: T, index: () => number) => JSX.Element
}) {
  const ctx = usePlugin()
  const [open, setOpen] = createSignal(props.initiallyOpen ?? false)
  const [limit, setLimit] = createSignal(10)

  return (
    <Show when={props.items.length}>
      <details
        class="rounded-md border border-border-weak-base text-12-regular text-text-base"
        open={open()}
        onToggle={(event) => {
          setOpen(event.currentTarget.open)

          if (!event.currentTarget.open) setLimit(10)
        }}
      >
        <summary class="cursor-pointer px-3 py-2 hover:bg-surface-base-hover">
          <span class="text-text-strong">{props.label}</span> · {props.items.length}
          <Show when={props.total}>{(total) => <span class="ms-2 text-text-weak tabular-nums">{total()}</span>}</Show>
        </summary>
        <Show when={open()}>
          <div class="px-3 pb-2">
            <For each={props.items.slice(0, limit())}>{props.children}</For>
            <Show when={props.items.length > limit()}>
              <Button size="small" variant="ghost" onClick={() => setLimit(limit() + 10)}>
                {ctx.t("group.more")}
              </Button>
            </Show>
          </div>
        </Show>
      </details>
    </Show>
  )
}
