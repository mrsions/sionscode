import { createEffect, createSignal, createUniqueId, onCleanup, Show } from "solid-js"
import { Portal } from "solid-js/web"
import { makeEventListener } from "@solid-primitives/event-listener"
import { Menu } from "@opencode/ui/menu"
import { writeClipboard } from "@opencode/session-ui/copy"
import { useLanguage } from "@/runtime/i18n/language"
import { formatServerError } from "@/runtime/server/errors"
import { useWebInteractions } from "@/settings/web-interactions"
import { showToast } from "@/shell/notifications/toast"
import { findWebLink, type WebLink } from "./web-link-target"

type PositionedLink = { link: WebLink; x: number; y: number }

export function WebLinkActions() {
  const language = useLanguage()
  const enabled = useWebInteractions()
  const [hover, setHover] = createSignal<PositionedLink>()
  const [menu, setMenu] = createSignal<PositionedLink & { text: string }>()
  const tooltipID = createUniqueId()
  let opener: HTMLElement | undefined
  let keyboardOpen = false

  createEffect(() => {
    if (!enabled("linkTooltips")) return
    const hide = () => setHover(undefined)

    const show = (event: PointerEvent | FocusEvent) => {
      if (event instanceof PointerEvent && event.pointerType === "touch") return
      const link = findWebLink(event.target)

      if (!link || menu() || link.element.closest("[data-suppress-link-tooltip]")) return hide()

      if (hover()?.link.element === link.element) return
      const box = link.element.getBoundingClientRect()
      setHover({ link, x: box.left, y: box.bottom })
    }

    makeEventListener(document, "pointerover", show)
    makeEventListener(document, "focusin", show)
    makeEventListener(document, "focusout", hide)
    makeEventListener(document, "pointerout", (event) => {
      const target = event.relatedTarget

      if (!(target instanceof Node && hover()?.link.element.contains(target))) hide()
    })
    makeEventListener(document, "scroll", hide, { capture: true, passive: true })
    makeEventListener(window, "blur", hide)
    makeEventListener(window, "resize", hide)
    makeEventListener(document, "keydown", (event) => {
      if (event.key === "Escape") hide()
    })
    onCleanup(hide)
  })

  createEffect(() => {
    if (!enabled("linkMenu")) return

    const open = (event: MouseEvent | KeyboardEvent) => {
      if (event.defaultPrevented || (event.target instanceof HTMLElement && event.target.isContentEditable)) return
      const link = findWebLink(event.target)

      if (!link) return
      event.preventDefault()
      const range = window.getSelection()

      const selected =
        range && link.element.contains(range.anchorNode) && link.element.contains(range.focusNode) && range.toString()

      opener = link.element
      keyboardOpen = event instanceof KeyboardEvent
      const box = link.element.getBoundingClientRect()
      const pointer = event instanceof MouseEvent && (event.clientX || event.clientY)
      setHover(undefined)
      setMenu({
        link,
        x: pointer ? event.clientX : box.left,
        y: pointer ? event.clientY : box.bottom,
        text: selected || link.element.innerText.trim() || link.element.getAttribute("aria-label") || link.address,
      })
    }

    makeEventListener(document, "contextmenu", open)
    makeEventListener(document, "keydown", (event) => {
      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) open(event)
    })
    onCleanup(() => setMenu(undefined))
  })

  const run = async (action: () => void | Promise<void>) => {
    try {
      await action()
    } catch (error) {
      showToast({ variant: "error", title: language.t("common.requestFailed"), description: formatServerError(error) })
    }
  }

  const copy = async (text: string) => {
    if (!(await writeClipboard(text))) throw new Error(language.t("provider.connect.copyFailed"))
    showToast({ title: language.t("common.copied") })
  }

  const save = async (link: WebLink) => {
    if (!link.read) return
    const name = window.prompt(language.t("webLink.filename"), link.filename)?.trim()

    if (!name) return
    let blob: Blob

    try {
      blob = await link.read()
    } catch (error) {
      if (!link.open || new URL(link.address).origin === window.location.origin) throw error
      showToast({
        title: language.t("webLink.saveExternal"),
        description: language.t("webLink.saveInBrowser"),
        actions: [{ label: language.t("webLink.open"), onClick: link.open }],
      })

      return
    }

    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = name
    document.body.append(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  return (
    <>
      <Show when={hover()} keyed>
        {(target) => {
          const owner = target.link.element
          const previous = owner.getAttribute("aria-describedby")
          owner.setAttribute("aria-describedby", [previous, tooltipID].filter(Boolean).join(" "))
          onCleanup(() => {
            const remaining = (owner.getAttribute("aria-describedby") ?? "")
              .split(/\s+/)
              .filter((id) => id && id !== tooltipID)

            if (remaining.length) owner.setAttribute("aria-describedby", remaining.join(" "))
            else owner.removeAttribute("aria-describedby")
          })

          return (
            <Portal>
              <div
                role="tooltip"
                id={tooltipID}
                dir="ltr"
                data-component="web-link-tooltip"
                ref={(element) =>
                  queueMicrotask(() => {
                    if (!element.isConnected) return
                    const rect = element.getBoundingClientRect()
                    element.style.left = `${Math.max(6, Math.min(target.x, window.innerWidth - rect.width - 6))}px`
                    element.style.top = `${target.y + rect.height + 8 < window.innerHeight ? target.y + 6 : Math.max(6, owner.getBoundingClientRect().top - rect.height - 6)}px`
                  })
                }
                class="pointer-events-none fixed z-[1000] w-max max-w-[min(36rem,calc(100vw-12px))] rounded-md bg-v2-background-bg-layer-01 px-2 py-1 text-xs text-v2-text-text-base shadow-[var(--v2-elevation-floating)] [overflow-wrap:anywhere]"
              >
                {target.link.address}
              </div>
            </Portal>
          )
        }}
      </Show>
      <Menu
        modal={false}
        placement="bottom-start"
        gutter={2}
        open={!!menu()}
        onOpenChange={(open) => {
          if (!open) setMenu(undefined)
        }}
      >
        <Portal>
          <Menu.Trigger
            as="span"
            aria-hidden="true"
            disabled
            class="pointer-events-none fixed size-px"
            style={{ left: `${menu()?.x ?? 0}px`, top: `${menu()?.y ?? 0}px` }}
          />
        </Portal>
        <Menu.Portal>
          <Menu.Content
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              const active = document.activeElement

              if (active && active !== document.body && !active.closest('[role="menu"]')) return
              opener?.focus({ preventScroll: true, focusVisible: keyboardOpen })
            }}
          >
            <Show when={menu()}>
              {(target) => (
                <>
                  <Menu.Item onSelect={() => void run(() => copy(target().text))}>
                    {language.t("webLink.copyText")}
                  </Menu.Item>
                  <Menu.Item onSelect={() => void run(() => copy(target().link.address))}>
                    {language.t("ui.textField.copyLink")}
                  </Menu.Item>
                  <Show when={target().link.folder}>
                    {(folder) => (
                      <Menu.Item onSelect={() => void run(folder())}>
                        {language.t("project.settings.folder.open")}
                      </Menu.Item>
                    )}
                  </Show>
                  <Show when={target().link.open}>
                    {(open) => <Menu.Item onSelect={() => open()()}>{language.t("webLink.open")}</Menu.Item>}
                  </Show>
                  <Show when={target().link.read}>
                    <Menu.Item onSelect={() => void run(() => save(target().link))}>
                      {language.t("webLink.saveAs")}
                    </Menu.Item>
                  </Show>
                </>
              )}
            </Show>
          </Menu.Content>
        </Menu.Portal>
      </Menu>
    </>
  )
}
