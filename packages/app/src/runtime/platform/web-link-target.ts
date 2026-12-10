import type { Files, MountedSession } from "@opencode/plugin/gui"
import { encodeFilePath, getDirectory, getFilename, isMachinePath, parsePathLineSuffix } from "@opencode/util/path"
import { sessionURL } from "@/shell/routes/session"
import { ServerConnection } from "@/runtime/server/registry"

type Scope = { session: () => MountedSession; files: Files; browse: (directory: string) => void }

const panes = new WeakMap<Element, Scope>()

export function registerWebLinkPane(pane: Element, scope: Scope) {
  panes.set(pane, scope)
}

export type WebLink = {
  element: HTMLElement
  address: string
  filename: string
  open?: () => void
  folder?: () => void | Promise<void>
  read?: () => Promise<Blob>
}

export function findWebLink(target: EventTarget | null): WebLink | undefined {
  if (!(target instanceof Element)) return

  // A code-styled label can look like a path of its own. The enclosing link owns its destination.
  const element =
    target.closest<HTMLElement>("a, [data-session-reference][data-session-id]") ??
    target.closest<HTMLElement>('[data-session-href], code[data-inline-code-kind="path"]')

  if (!element) return
  const pane = element.closest("[data-pane-row]")
  const scope = pane ? panes.get(pane) : undefined
  const session = scope?.session()

  const local = element.dataset.localLink || (element.dataset.inlineCodeKind === "path" && element.textContent?.trim())

  if (local && scope && session) {
    const parsed = parsePathLineSuffix(local)
    const path = scope.files.resolve(parsed.path)
    const absolute = scope.files.absolute(path) ? path : `${session.directory.replace(/[\\/]+$/, "")}/${path}`
    const machine = isMachinePath(absolute)
    const address = (machine ? absolute : `file://${encodeFilePath(absolute)}`) + local.slice(parsed.path.length)
    const isDirectory = /[\\/]$/.test(parsed.path)
    const directory = isDirectory ? absolute : getDirectory(absolute)
    const native = session.server.nativePaths
    const workspaceID = session.location?.workspaceID

    return {
      element,
      address,
      filename: getFilename(absolute),
      folder: native?.available(absolute, workspaceID)
        ? () => native.open(absolute, { workspaceID, reveal: !isDirectory })
        : machine
          ? undefined
          : () => scope.browse(directory),
      read: isDirectory
        ? undefined
        : async () => {
            const bytes = machine
              ? await session.server.client.experimental.machine.file.read({ path: absolute })
              : await session.server.client.file.read({
                  location: { ...session.location, directory },
                  path: getFilename(absolute),
                })

            return new Blob([new Uint8Array(bytes)])
          },
    }
  }

  if (element.dataset.appLink) {
    if (!element.hasAttribute("href") && element.getAttribute("role") !== "link") return

    // Application links keep their existing click review; the web menu can display and copy their original address.
    return { element, address: element.dataset.appLink, filename: "" }
  }

  const href =
    element.dataset.sessionId && session
      ? sessionURL(ServerConnection.Key.make(session.server.id), element.dataset.sessionId)
      : element.dataset.sessionHref || element.getAttribute("href")

  if (!href || !URL.canParse(href, document.baseURI)) return
  const url = new URL(href, document.baseURI)
  const web = url.protocol === "https:" || url.protocol === "http:"

  if (!web && !["mailto:", "tel:"].includes(url.protocol)) return

  return {
    element,
    address: url.href,
    filename: getFilename(url.pathname) || url.hostname,
    open: web ? () => void window.open(url.href, "_blank", "noopener,noreferrer") : undefined,
    read: !web
      ? undefined
      : async () => {
          const response = await fetch(url.href, { credentials: "same-origin" })

          if (!response.ok) throw new Error(`${response.status} ${response.statusText}`)

          return response.blob()
        },
  }
}
