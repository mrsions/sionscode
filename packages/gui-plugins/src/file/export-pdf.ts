import html2canvas from "html2canvas-pro"
import { PDFDocument, PageSizes } from "pdf-lib"

// Keep lines and small table rows together without allocating a document-sized canvas.
function pageEnds(doc: Document, height: number, limit: number) {
  const intervals: { top: number; bottom: number }[] = []
  const nodes = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT)
  const range = doc.createRange()

  for (let text = nodes.nextNode(); text; text = nodes.nextNode()) {
    range.selectNodeContents(text)
    intervals.push(...range.getClientRects())
  }

  for (const item of doc.querySelectorAll("img,tr")) {
    const box = item.getBoundingClientRect()

    if (box.height < limit) intervals.push(box)
  }

  intervals.sort((a, b) => a.top - b.top)
  const ends: number[] = []
  let start = 0
  let index = 0

  while (start < height) {
    let end = start + limit

    while (index < intervals.length && intervals[index].top < end) {
      const box = intervals[index++]

      if (box.bottom > end && box.top > start + limit / 2) end = Math.floor(box.top)
    }

    start = Math.min(end, height)
    ends.push(start)
  }

  return ends
}

export async function pdf(doc: Document, title: string, signal: AbortSignal, office: boolean) {
  const file = await PDFDocument.create()
  file.setTitle(title)
  const pages = doc.querySelectorAll<HTMLImageElement>("img.word-page")

  if (office && pages.length && pages.length === doc.querySelector("main")?.children.length) {
    for (const image of pages) {
      signal.throwIfAborted()
      const jpg = await file.embedJpg(image.src)
      const size = jpg.scale(72 / 192)
      const page = file.addPage([size.width, size.height])
      page.drawImage(jpg, size)
    }

    return file.save()
  }

  const [w, h] = PageSizes.A4
  const width = doc.documentElement.scrollWidth
  const height = Math.max(doc.body.scrollHeight, Math.ceil(doc.body.getBoundingClientRect().height))
  const margin = 24
  const ratio = (w - 2 * margin) / width
  const limit = Math.floor((h - 2 * margin) / ratio)

  if (!limit || !height) throw new Error("Invalid page size")
  let y = 0

  for (const bottom of pageEnds(doc, height, limit)) {
    signal.throwIfAborted()

    const canvas = await html2canvas(doc.body, {
      logging: false,
      scale: Math.min(2, 2600 / width),
      width,
      height: bottom - y,
      y,
    })

    const image = await file.embedJpg(canvas.toDataURL("image/jpeg", 0.95))
    canvas.width = 0
    const page = file.addPage(PageSizes.A4)
    const size = (bottom - y) * ratio
    page.drawImage(image, { x: margin, y: h - margin - size, width: width * ratio, height: size })
    y = bottom
  }

  return file.save()
}
