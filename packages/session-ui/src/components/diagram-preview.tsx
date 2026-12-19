import { useDialog } from "@opencode/ui/context/dialog"
import { DiagramPreview } from "@opencode/ui/diagram-preview"
import { Show, useContext } from "solid-js"
import { DiagramActionsContext } from "../context/diagram-actions"
import { DiagramActionMenu } from "./diagram-actions"

const diagramSelector = '[data-component="markdown-mermaid"]'

const maximizeSelector = '[data-slot="markdown-mermaid-maximize"]'

export function inlineDiagramTarget(element: Element, keyboard: boolean) {
  const diagram = keyboard
    ? element.closest(maximizeSelector)?.parentElement?.querySelector(`:scope > ${diagramSelector}`)
    : element.closest(diagramSelector)

  const svg = diagram?.querySelector(":scope > svg")
  const source = diagram?.parentElement?.querySelector(":scope > pre > code")?.textContent

  if (!(svg instanceof SVGSVGElement) || source == null) return

  return { svg, source }
}

// Opens a rendered Mermaid diagram maximized when its button is pressed. The preview gets its own copy, so the diagram
// in the message stays where it is, and keeps updating while it streams.
export function createDiagramPreview() {
  const dialog = useDialog()
  const actions = useContext(DiagramActionsContext)

  return (root: HTMLElement) => {
    const open = (event: MouseEvent) => {
      const button = event.target instanceof Element && event.target.closest(maximizeSelector)

      if (!button) return

      const target = inlineDiagramTarget(button, true)

      if (!target) return
      const svg = target.svg.cloneNode(true)

      if (!(svg instanceof SVGSVGElement)) return
      event.preventDefault()
      dialog.show(() => (
        <DiagramPreview
          svg={svg}
          actions={(surface) => (
            <Show when={actions()}>
              <DiagramActionMenu
                surface={surface}
                target={(element, keyboard) =>
                  keyboard || svg.parentElement?.contains(element) ? { svg, source: target.source } : undefined
                }
              />
            </Show>
          )}
        />
      ))
    }

    root.addEventListener("click", open)

    return () => root.removeEventListener("click", open)
  }
}
