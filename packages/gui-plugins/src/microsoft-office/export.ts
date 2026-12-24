import { hiddenAt } from "./sheet-cells"
import type { SheetMethods } from "./sheet-protocol"
import type { WordMethods } from "./word-protocol"
import { createWorkerClient, movableBuffer } from "./worker-rpc"

async function word(bytes: ArrayBuffer, signal: AbortSignal) {
  const client = createWorkerClient<WordMethods>(
    new Worker(new URL("./document.worker.ts", import.meta.url), { type: "module" }),
  )

  const body = document.createElement("main")

  try {
    const opened = await client.call("open", { bytes }, { transfer: [bytes], signal })
    let pages = opened.pages

    if (opened.loading) {
      for (;;) {
        const step = await client.call("layout", undefined, { signal })

        if (!step.done) continue
        pages = step.pages
        break
      }
    }

    for (const [index, page] of pages.entries()) {
      const bitmap = await client.call("paint", { index, scale: 1, ratio: 2 }, { signal })

      if (!bitmap) throw new Error("Missing page")
      const canvas = document.createElement("canvas")
      canvas.width = bitmap.width
      canvas.height = bitmap.height

      try {
        const context = canvas.getContext("2d")

        if (!context) throw new Error("Missing canvas context")
        context.fillStyle = page.background ?? "white"
        context.fillRect(0, 0, canvas.width, canvas.height)
        context.drawImage(bitmap, 0, 0)
      } finally {
        bitmap.close()
      }

      const image = document.createElement("img")
      image.className = "word-page"
      image.src = canvas.toDataURL("image/jpeg", 0.95)
      body.append(image)
    }

    return body
  } finally {
    client.close()
  }
}

async function workbook(bytes: ArrayBuffer, signal: AbortSignal) {
  const client = createWorkerClient<SheetMethods>(
    new Worker(new URL("./spreadsheet.worker.ts", import.meta.url), { type: "module" }),
  )

  const body = document.createElement("main")
  let remaining = 200_000

  try {
    const opened = await client.call("open", { bytes }, { transfer: [bytes], signal })

    if (!opened) throw new Error("Missing workbook")

    for (const { index: sheet, name } of opened.tabs) {
      const { used, hidden } = await client.call("show", { sheet }, { signal })
      const title = document.createElement("h2")
      title.textContent = name
      body.append(title)

      if (!used) continue

      remaining -= (used.bottom - used.top + 1) * (used.right - used.left + 1)

      if (remaining < 0) throw new Error("Workbook too large")
      const table = document.createElement("table")
      body.append(table)

      for (let top = used.top; top <= used.bottom; top += 256) {
        const range = { ...used, top, bottom: Math.min(top + 255, used.bottom) }
        const rows = await client.call("cells", { sheet, range }, { signal })

        for (const [i, values] of rows.entries()) {
          if (hiddenAt(hidden.rows, top + i)) continue
          const row = table.insertRow()

          for (const [j, value] of values.entries()) {
            if (!hiddenAt(hidden.columns, used.left + j)) row.insertCell().textContent = value
          }
        }
      }
    }

    return body
  } finally {
    client.close()
  }
}

export function render(kind: "document" | "spreadsheet", bytes: Uint8Array, signal: AbortSignal) {
  signal.throwIfAborted()

  return kind === "document" ? word(movableBuffer(bytes), signal) : workbook(movableBuffer(bytes), signal)
}
