import { useDialog } from "@opencode/ui/context/dialog"
import { useI18n } from "@opencode/ui/context/i18n"
import { useMediaGallery } from "@opencode/ui/context/media-gallery"
import { ImagePreview } from "@opencode/ui/image-preview"
import { createMemo, createSignal } from "solid-js"

const ITEM = "data-image-preview-item"

type PreviewItem = { src: string; alt?: string; origin: HTMLElement; videoSlide?: boolean }

/** Snapshot the visible reply or attachment group on open, never as transcript tokens arrive. */
export function showImagePreview(dialog: ReturnType<typeof useDialog>, item: PreviewItem) {
  return dialog.show(() => {
    const enhanced = useMediaGallery()
    const items = previewItems(item.origin, enhanced())
    const start = items.findIndex((candidate) => candidate.origin === item.origin)

    if (start < 0 || items.length < 2) return <ImagePreview {...item} />
    items[start] = item
    const [index, setIndex] = createSignal(start)
    const current = createMemo(() => items[index()])

    return (
      <ImagePreview
        src={current().src}
        alt={current().alt}
        origin={current().origin}
        videoSlide={current().videoSlide}
        previous={index() > 0}
        next={index() + 1 < items.length}
        onStep={(offset) => setIndex((i) => Math.min(Math.max(i + offset, 0), items.length - 1))}
      />
    )
  })
}

function previewItems(origin: HTMLElement, enhanced: boolean): PreviewItem[] {
  const attachments = origin.closest('[data-slot="user-message-attachments"], [data-component="composer-attachments"]')

  if (attachments && !enhanced) return []
  const row = origin.closest<HTMLElement>("[data-timeline-row][data-message-id]")
  const turn = row?.dataset.messageId

  const rows =
    turn && !attachments && row?.dataset.timelineRow !== "UserMessage"
      ? `[data-timeline-row][data-message-id="${CSS.escape(turn)}"]:not([data-timeline-row="UserMessage"]) `
      : ""

  const scope =
    attachments ??
    (rows
      ? (origin.closest("[data-pane-row]") ?? document)
      : enhanced && origin.closest("[data-markdown-gallery], [data-component=markdown]"))

  if (!scope) return []
  const selector = `${rows}[${ITEM}]` + (enhanced ? `, ${rows}video[data-markdown-embed]` : "")

  return Array.from(scope.querySelectorAll<HTMLElement>(selector)).flatMap((element): PreviewItem[] => {
    const media =
      element instanceof HTMLMediaElement || element instanceof HTMLImageElement
        ? element
        : element.querySelector("img")

    const src = media?.currentSrc || media?.getAttribute("src")

    if (!src || !media) return []

    return [
      {
        src,
        origin: element,
        videoSlide: media instanceof HTMLVideoElement,
        alt: media instanceof HTMLImageElement ? media.alt : (media.getAttribute("aria-label") ?? undefined),
      },
    ]
  })
}

export function createImagePreview() {
  const dialog = useDialog()
  const i18n = useI18n()

  const open = (event: MouseEvent | KeyboardEvent) => {
    const image = event.currentTarget

    if (!(image instanceof HTMLImageElement)) return
    const src = image.currentSrc || image.getAttribute("src")

    if (!src) return
    const alt = image.alt || i18n.t("ui.imagePreview.alt")
    event.preventDefault()
    event.stopPropagation()
    showImagePreview(dialog, { src, alt, origin: image })
  }

  return (root: HTMLElement) => {
    root.querySelectorAll<HTMLImageElement>("img:not([data-markdown-favicon])").forEach((image) => {
      image.setAttribute("role", "button")
      image.setAttribute("aria-haspopup", "dialog")
      image.setAttribute("aria-label", image.alt || i18n.t("ui.imagePreview.alt"))
      image.setAttribute(ITEM, "")
      image.tabIndex = 0
      image.onclick = open
      image.onkeydown = (event) => {
        if (event.key !== "Enter" && event.key !== " ") return
        open(event)
      }
    })
  }
}
