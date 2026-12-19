import { makeEventListener } from "@solid-primitives/event-listener"
import { useI18n } from "@opencode/ui/context/i18n"
import { createOverlayFocus } from "@opencode/ui/context/overlay-focus"
import { Menu } from "@opencode/ui/menu"
import { showToast } from "@opencode/ui/toast"
import { createEffect, createSignal, onCleanup, Show } from "solid-js"
import { Portal } from "solid-js/web"
import { writeClipboard } from "./copy"
import { idlePress, transitionDiagramPress } from "./diagram-actions-machine"
import { diagramPNG, downloadDiagram } from "./diagram-export"

export type DiagramTarget = { svg: SVGSVGElement; source: string }

type MenuTarget = DiagramTarget & { x: number; y: number }

export function DiagramActionMenu(props: {
  surface: () => HTMLElement
  target: (element: Element, keyboard: boolean) => DiagramTarget | undefined
}) {
  const i18n = useI18n()
  const [menu, setMenu] = createSignal<MenuTarget>()
  const focus = createOverlayFocus()
  let content: HTMLElement | undefined

  createEffect(() => {
    const surface = props.surface()
    let press = idlePress
    let timer: ReturnType<typeof setTimeout> | undefined

    const clear = () => {
      clearTimeout(timer)
    }

    const cancel = () => {
      clear()
      press = transitionDiagramPress(press, { type: "cancel" })
    }

    const release = () => {
      clear()
      press = transitionDiagramPress(press, { type: "release" })
    }

    const open = (target: DiagramTarget, x: number, y: number) => {
      focus.openChanged(true)
      setMenu({ ...target, x, y })
    }

    const find = (event: Event, keyboard = false) =>
      event.target instanceof Element ? props.target(event.target, keyboard) : undefined

    makeEventListener(surface, "contextmenu", (event) => {
      const target = find(event)

      if (!target) return
      event.preventDefault()
      // Touch menus come from the cancellable timer; native events can arrive during a pinch.

      if (event instanceof PointerEvent && event.pointerType === "touch") return
      open(target, event.clientX, event.clientY)
    })

    makeEventListener(surface, "keydown", (event) => {
      if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return
      const target = find(event, true)

      if (!target) return
      event.preventDefault()
      const rect = target.svg.getBoundingClientRect()
      open(target, rect.left + rect.width / 2, rect.top + rect.height / 2)
    })

    // Listen for a second contact anywhere and for scrolling, even when it starts outside the diagram.
    makeEventListener(
      document,
      "pointerdown",
      (event) => {
        if (event.pointerType !== "touch") return
        cancel()

        if (!event.isPrimary || !(event.target instanceof Node) || !surface.contains(event.target)) return
        const target = find(event)

        if (!target) return
        const contact = { id: event.pointerId, x: event.clientX, y: event.clientY }
        press = transitionDiagramPress(press, { type: "start", contact })
        timer = setTimeout(() => {
          if (!target.svg.isConnected) return cancel()
          press = transitionDiagramPress(press, { type: "elapsed" })

          if (press.type === "held") open(target, contact.x, contact.y)
        }, 550)
      },
      true,
    )
    makeEventListener(
      document,
      "pointermove",
      (event) => {
        if (press.type === "idle") return
        press = transitionDiagramPress(press, {
          type: "move",
          contact: { id: event.pointerId, x: event.clientX, y: event.clientY },
        })

        if (press.type === "idle") cancel()
      },
      true,
    )
    makeEventListener(document, "pointerup", release, true)
    makeEventListener(document, "pointercancel", release, true)
    makeEventListener(
      surface,
      "touchend",
      (event) => {
        // Lifting the finger that opened the menu must not generate an outside click.
        if (press.type === "held" && event.cancelable) event.preventDefault()
        cancel()
      },
      { passive: false },
    )
    makeEventListener(surface, "touchcancel", cancel)
    makeEventListener(document, "scroll", cancel, { capture: true, passive: true })
    onCleanup(cancel)
  })

  const copyText = async (source: string) => {
    if (!(await writeClipboard(source))) throw new Error()
    showToast(i18n.t("ui.message.copied"))
  }

  const copyImage = async (svg: SVGSVGElement) => {
    if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
      showToast({ variant: "error", title: i18n.t("ui.diagramPreview.clipboardUnavailable") })

      return
    }
    // Start the write during the menu activation; the PNG can finish encoding after it.

    const png = diagramPNG(svg)
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })])
    showToast(i18n.t("ui.message.copied"))
  }

  const run = (action: () => void | Promise<void>) => {
    void Promise.try(action).catch(() => {
      showToast({ variant: "error", title: i18n.t("ui.diagramPreview.actionFailed") })
    })
  }

  return (
    <Menu
      modal={false}
      open={!!menu()}
      onOpenChange={(open) => {
        if (open) return
        focus.openChanged(false)
        setMenu(undefined)
      }}
    >
      <Show when={menu()}>
        <Portal>
          <Menu.Trigger
            as="span"
            disabled
            aria-hidden="true"
            style={{
              position: "fixed",
              "pointer-events": "none",
              width: "1px",
              height: "1px",
              left: `${menu()?.x ?? 0}px`,
              top: `${menu()?.y ?? 0}px`,
            }}
          />
        </Portal>
      </Show>
      <Menu.Portal>
        <Menu.Content
          ref={content}
          data-owns-escape=""
          aria-label={i18n.t("ui.diagramPreview.actions")}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            // Let Kobalte register the menu and its items before moving focus into the portal.
            queueMicrotask(() => content?.focus({ preventScroll: true }))
          }}
          onCloseAutoFocus={(event) => focus.restore(event)}
        >
          <Show when={menu()}>
            {(target) => (
              <>
                <Menu.Item onSelect={() => run(() => copyText(target().source))}>
                  {i18n.t("ui.diagramPreview.copyText")}
                </Menu.Item>
                <Menu.Item
                  onSelect={() =>
                    run(() =>
                      downloadDiagram(new Blob([target().source], { type: "text/plain;charset=utf-8" }), "diagram.mmd"),
                    )
                  }
                >
                  {i18n.t("ui.diagramPreview.downloadText")}
                </Menu.Item>
                <Menu.Item onSelect={() => run(() => copyImage(target().svg))}>
                  {i18n.t("ui.diagramPreview.copyImage")}
                </Menu.Item>
                <Menu.Item
                  onSelect={() => run(async () => downloadDiagram(await diagramPNG(target().svg), "diagram.png"))}
                >
                  {i18n.t("ui.diagramPreview.saveImage")}
                </Menu.Item>
              </>
            )}
          </Show>
        </Menu.Content>
      </Menu.Portal>
    </Menu>
  )
}
