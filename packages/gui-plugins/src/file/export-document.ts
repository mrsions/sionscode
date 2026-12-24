import DOMPurify from "dompurify"
import { marked } from "marked"
import type { ReadMarkdownImage } from "@opencode/session-ui/context/markdown"
import { resolveArtifactPath, splitFrontmatter } from "./artifact"

type Options = {
  input: { type: "markdown" | "html"; text: string } | { render: (signal: AbortSignal) => Promise<HTMLElement> }
  format: "html" | "pdf" | "print"
  name: string
  dir: string
  signal: AbortSignal
  readImage?: ReadMarkdownImage
}

const style = `
body { margin: auto; max-width: 54rem; padding: 2rem; color: #202124; background: white; line-height: 1.6; overflow-wrap: anywhere }
h1,h2,h3,h4 { line-height: 1.3; break-after: avoid }
blockquote { border-inline-start: 3px solid #ccc; margin-inline: 0; padding-inline-start: 1em }
pre,code { background: #f4f5f7; border-radius: 4px; padding: .12em .25em }
pre { white-space: pre-wrap; padding: 1em }
table { border-collapse: collapse; max-width: 100% }
td,th { border: 1px solid #ccc; padding: .25em .55em; white-space: pre-wrap }
th,tr:nth-child(even) { background: #f6f7f8 }
img { max-width: 100%; height: auto }
tr,img { break-inside: avoid }
.word-page { display: block; break-after: page }
.word-page:last-child { break-after: auto }
@media print { body { padding: 0; max-width: none } .word-page { max-height: 96vh; margin: auto } }
`

async function inlineImages(root: HTMLElement, options: Options) {
  for (const image of root.querySelectorAll("img")) {
    options.signal.throwIfAborted()
    const src = image.getAttribute("src")

    if (!src || /^data:image\//i.test(src)) continue
    image.removeAttribute("src")

    if (/^[a-z]+:|^[\\/]/i.test(src) || !options.readImage) continue
    const local = src.split(/[?#]/)[0]
    let path: string | undefined

    try {
      path = resolveArtifactPath(options.dir, decodeURIComponent(local))
    } catch {
      continue
    }

    if (!path) continue
    const blob = await options.readImage(path, options.signal).catch(() => undefined)

    if (!blob?.type.startsWith("image/")) continue
    const reader = new FileReader()
    await new Promise<void>((resolve, reject) => {
      reader.onload = () => resolve()
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(blob)
    })

    image.src = String(reader.result)
  }
}

async function content(options: Options) {
  const input = options.input

  if ("render" in input) return input.render(options.signal)

  const markdown = input.type === "markdown" ? splitFrontmatter(input.text) : undefined
  const html = markdown ? await marked.parse(markdown.body) : input.text

  const body = DOMPurify.sanitize(html, {
    WHOLE_DOCUMENT: true,
    RETURN_DOM: true,
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["form", "base", "link", "meta", "video", "audio", "source"],
    FORBID_ATTR: ["srcset", "ping", "autofocus", "loading"],
  })

  if (!(body instanceof Element)) throw new Error("Invalid document")
  const main = body.ownerDocument.createElement("main")
  main.append(...body.querySelectorAll("head style"))
  const source = body.querySelector("body") ?? body

  while (source.firstChild) main.append(source.firstChild)

  if (markdown?.properties) {
    const table = document.createElement("table")

    for (const { key, value } of markdown.properties) {
      const row = table.insertRow()
      row.insertCell().textContent = key
      row.insertCell().textContent = value
    }

    main.prepend(table)
  }

  await inlineImages(main, options)

  return main
}

function download(name: string, blob: Blob) {
  const link = document.createElement("a")
  link.href = URL.createObjectURL(blob)
  link.download = name
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(link.href), 30_000)
}

export async function exportDocument(options: Options) {
  const { name, format, signal } = options
  const title = name.replace(/\.[^.]+$/, "")
  const body = await content(options)
  signal.throwIfAborted()
  const doc = document.implementation.createHTMLDocument(title)
  const policy = doc.createElement("meta")
  policy.httpEquiv = "Content-Security-Policy"
  policy.content =
    "default-src 'none'; img-src data:; style-src 'unsafe-inline'; frame-src 'self'; base-uri 'self'; form-action 'none'"
  const charset = doc.createElement("meta")
  charset.setAttribute("charset", "utf-8")
  const css = doc.createElement("style")
  css.textContent = style
  doc.head.prepend(charset, policy, css)
  doc.body.append(body)
  const html = "<!doctype html>" + doc.documentElement.outerHTML

  if (format === "html") {
    download(title + ".html", new Blob([html], { type: "text/html;charset=utf-8" }))

    return
  }

  const frame = document.createElement("iframe")
  frame.setAttribute("sandbox", "allow-same-origin allow-modals")
  frame.setAttribute("aria-hidden", "true")
  frame.tabIndex = -1
  frame.style.cssText = "position:fixed;left:-10000px;top:0;width:800px;height:1131px;border:none"
  const remove = () => frame.remove()
  signal.addEventListener("abort", remove, { once: true })

  try {
    await new Promise<void>((resolve, reject) => {
      frame.onload = () => resolve()
      frame.onerror = reject
      frame.srcdoc = html
      document.body.append(frame)
    })
    signal.throwIfAborted()
    const win = frame.contentWindow

    if (!win) throw new Error("Missing document")

    if (format === "print") {
      win.addEventListener("afterprint", remove, { once: true })
      win.print()
      window.setTimeout(remove, 120_000)

      return
    }

    const { pdf } = await import("./export-pdf")
    signal.throwIfAborted()
    const data = await pdf(win.document, title, signal, "render" in options.input)
    signal.throwIfAborted()
    download(title + ".pdf", new Blob([data.slice()], { type: "application/pdf" }))
  } catch (error) {
    remove()
    throw error
  } finally {
    signal.removeEventListener("abort", remove)

    if (format !== "print") remove()
  }
}
