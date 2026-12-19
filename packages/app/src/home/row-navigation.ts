import { scrollKey } from "@opencode/ui/scroll-view"
import type { JSX } from "solid-js"

// Page by the space left between the sticky header and footer. Measure actual positions
// because mobile rows can have two lines and date headings break up the session list.
function pageTarget(rows: HTMLButtonElement[], index: number, direction: number) {
  const start = rows[index]
  const viewport = start.closest<HTMLElement>("[data-scrollable]")

  if (!viewport) return start
  const style = getComputedStyle(start)
  const rect = start.getBoundingClientRect()

  const distance =
    viewport.clientHeight - parseFloat(style.scrollMarginTop) - parseFloat(style.scrollMarginBottom) - rect.height

  let target = start

  while (rows[index + direction]) {
    index += direction
    target = rows[index]

    if (Math.abs(target.getBoundingClientRect().top - rect.top) >= distance) break
  }

  // Keep the focused row at its old screen position until we reach either end.
  viewport.scrollTop += target.getBoundingClientRect().top - rect.top

  return target
}

export function focusHomeRow(target: HTMLButtonElement) {
  // Don't cover the next title with the address preview while stepping through rows.
  target.dataset.suppressLinkTooltip = ""
  target.focus({ preventScroll: true })
  delete target.dataset.suppressLinkTooltip
  target.scrollIntoView({ block: "nearest", inline: "nearest" })
}

export function homeRowNavigation(selector: string): JSX.EventHandler<HTMLDivElement, KeyboardEvent> {
  return (event) => {
    // Space activates the button. Leave inputs, menus and modified shortcuts alone.
    if (event.defaultPrevented || event.isComposing || event.key === " ") return

    if (!(event.target instanceof HTMLButtonElement)) return
    const key = scrollKey(event)

    if (!key) return
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(selector))

    const index = rows.indexOf(event.target)

    if (index < 0) return
    event.preventDefault()
    // The enclosing ScrollView must not scroll the session list a second time.
    event.stopPropagation()

    const target = (() => {
      if (key === "home") return rows[0]

      if (key === "end") return rows[rows.length - 1]

      if (key === "up") return rows[Math.max(0, index - 1)]

      if (key === "down") return rows[Math.min(rows.length - 1, index + 1)]

      return pageTarget(rows, index, key === "page-up" ? -1 : 1)
    })()

    focusHomeRow(target)
  }
}
