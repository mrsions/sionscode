import { Icon } from "@opencode/ui/icon"
import "@opencode/ui/text-input.css"
import { For, Show } from "solid-js"
import type { TimelineSearchController } from "./search-controller"
import "./search-bar.css"

export function TimelineSearchBar(props: {
  controller: TimelineSearchController
  mobile?: boolean
  onClose?: () => void
}) {
  const c = props.controller

  const close = () => {
    c.query.close()
    props.onClose?.()
  }

  return (
    <Show when={c.visible()}>
      <div
        data-component="timeline-search-bar"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return
          event.preventDefault()
          event.stopPropagation()
          close()
        }}
        data-mobile={props.mobile ? "" : undefined}
        class={props.mobile ? "w-full" : "h-7 w-[240px] max-w-[50vw] shrink-0"}
      >
        <div data-component="text-input-v2" data-appearance="base" data-leading-icon class="!w-full max-w-full">
          <div data-slot="text-input-v2-value">
            <span data-slot="text-input-v2-leading-icon">
              <Icon name="magnifying-glass" />
            </span>
            <input
              ref={c.element.setInput}
              data-slot="text-input-v2-input"
              type="search"
              value={c.query.value()}
              placeholder={c.query.placeholder()}
              aria-label={c.query.placeholder()}
              onInput={(event) => c.query.setValue(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return

                if (event.key === "Enter") {
                  event.preventDefault()
                  c.result.move(event.shiftKey ? -1 : 1)

                  return
                }

                if (event.key === "ArrowDown") {
                  event.preventDefault()
                  c.result.move(1)

                  return
                }

                if (event.key === "ArrowUp") {
                  event.preventDefault()
                  c.result.move(-1)

                  return
                }
              }}
            />
          </div>
          <span
            role="status"
            data-slot="timeline-search-count"
            class="max-w-[42%] shrink-0 self-center truncate text-[11px] text-v2-text-text-muted [font-weight:440] tabular-nums empty:hidden"
          >
            <Show when={c.result.showCount()}>
              {c.result.count() ? `${c.result.activeDisplay()}/${c.result.count()}` : c.query.noResults()}
            </Show>
          </span>
          <div class="flex shrink-0 self-center items-center">
            <Show when={!c.result.showCount() || c.result.count() > 0}>
              <For each={[-1, 1]}>
                {(delta) => (
                  <button
                    type="button"
                    class="flex size-5 shrink-0 self-center items-center justify-center rounded-[4px] border-0 bg-transparent p-0 text-v2-icon-icon-muted hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:-outline-offset-2 disabled:pointer-events-none disabled:opacity-40"
                    disabled={c.result.count() === 0}
                    aria-label={delta < 0 ? c.result.previousLabel() : c.result.nextLabel()}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => c.result.move(delta)}
                  >
                    <Icon name="chevron-down" classList={{ "rotate-180": delta < 0 }} />
                  </button>
                )}
              </For>
            </Show>
            <button
              type="button"
              class="-me-1 flex size-5 shrink-0 self-center items-center justify-center rounded-[4px] border-0 bg-transparent p-0 text-v2-icon-icon-muted hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:-outline-offset-2"
              aria-label={c.query.closeLabel()}
              onMouseDown={(event) => event.preventDefault()}
              onClick={close}
            >
              <Icon name="close" />
            </button>
          </div>
        </div>
      </div>
    </Show>
  )
}
