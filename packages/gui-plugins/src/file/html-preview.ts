import { Option, Schema } from "effect"
import { onCleanup } from "solid-js"
import { makeEventListener } from "@solid-primitives/event-listener"
import type { FileContent, MountedSession } from "@opencode/plugin/gui"
import { artifactMime } from "@opencode/util/artifact"
import { getDirectory, isMachinePath } from "@opencode/util/path"
import { uuid } from "@opencode/util/uuid"
import { resolveArtifactPath } from "./artifact"
import { findableHtml } from "./find"

const decodeRequest = Schema.decodeUnknownOption(
  Schema.Struct({ op: Schema.Literals(["image", "open"]), href: Schema.String }),
)

function relativePath(href: string) {
  try {
    const path = decodeURIComponent(href.split(/[?#]/, 1)[0]!).replaceAll("\\", "/")

    if (!path || /[:\0]|^(?:\/|~(?:\/|$))/.test(path)) return

    return path
  } catch {
    return
  }
}

/** One sandboxed document owns its port and image reads until its blob URL is replaced. */
export function previewHtml(input: {
  content: FileContent
  path: string
  frame: () => HTMLIFrameElement | undefined
  session: MountedSession
  openFile: (href: string, base: string) => void
  openWeb: (href: string) => void
}) {
  const token = uuid()
  const base = /[/\\]/.test(input.path) ? getDirectory(input.path) : ""
  const controller = new AbortController()
  const { signal } = controller
  onCleanup(() => controller.abort())

  const disconnect = makeEventListener(window, "message", (event) => {
    const port = event.ports[0]

    if (!port || event.source !== input.frame()?.contentWindow || event.data !== token) return
    disconnect()
    signal.addEventListener("abort", () => port.close(), { once: true })

    port.onmessage = ({ data }) => {
      const request = decodeRequest(data)

      if (Option.isNone(request) || signal.aborted) return
      const { op, href } = request.value

      if (op === "open" && /^https?:\/\//i.test(href)) return input.openWeb(href)
      const path = relativePath(href)

      if (!path) return

      if (op === "open") return input.openFile(path, base)

      // Automatic reads are exact, image-only and rooted at this document. Never search other
      // folders for a missing file, or pass a credentialed server URL to the document.
      const local = resolveArtifactPath("", path)
      const type = artifactMime(path)

      if (!local || !type?.startsWith("image/")) return
      const client = input.session.server.client
      const absolute = /^(?:[a-z]:)?\//i.test(base)
      const directory = absolute ? base : input.session.directory

      const read = isMachinePath(base)
        ? client.experimental.machine.file.read({ path: base + local }, { signal })
        : client.file.read({ path: absolute ? local : base + local, location: { directory } }, { signal })

      void read.then(
        (bytes) => {
          if (signal.aborted) return
          const blob = new Blob([new Uint8Array(bytes)], { type })
          port.postMessage({ href, blob })
        },
        () => {}, // A missing image keeps the document's alt text.
      )
    }
  })

  const src = new URL("./html-frame.js?no-inline", import.meta.url).href

  return findableHtml(input.content, `<script src="${src}" data-preview="${token}"></script>`)
}
