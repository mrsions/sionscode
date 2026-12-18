import { onCleanup, onMount } from "solid-js"
import { unwrap } from "solid-js/store"
import { makeEventListener } from "@solid-primitives/event-listener"
import { createBlobReference } from "@/runtime/persistence/drafts"
import { dragOutText, draggingOut } from "@/runtime/platform/drag-out"
import type { ServerConnection } from "@/runtime/server/registry"
import { droppedSession, sessionDragType } from "@/session/drag-link"
import { uuid } from "@opencode/util/uuid"
import type { ComposerPrompt } from "../types"
import type { ImageAttachmentPart, PathAttachmentPart } from "../state"
import { attachmentHints, insertAttachmentMention, isAttachment } from "../prompt-parts"
import type { AttachmentDestination } from "./destination"
import { uploads } from "./uploads"

// Keep the browser's File only while its path part is alive. A picker remount can
// reuse it, but persisted drafts and prompt payloads must never contain the bytes.
const sources = new WeakMap<PathAttachmentPart, File>()

export function attachmentSource(part: PathAttachmentPart) {
  return sources.get(unwrap(part))
}

type PromptTarget = {
  /** The draft the prompt belongs to, which owns uploads started for it across composer remounts. */
  scope?: object
  current: () => ComposerPrompt
  cursor: () => number | undefined
  set: (prompt: ComposerPrompt, cursor?: number) => void
}

export type ComposerAttachmentConfig = {
  sessionServer?: () => ServerConnection.Key | undefined
  picker?: (
    options: { defaultPath?: string; multiple?: boolean; accept?: string[] },
    onFile: (file: File) => Promise<boolean>,
  ) => Promise<void>
  directory: () => string
  destination: () => AttachmentDestination
  isDialogActive: () => boolean
  duplicate: () => void
  onMissingSource?: (filename: string, hint?: string) => () => void
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- a failed attachment is opaque; the host formats it
  onError: (error: unknown) => void
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- a failed upload is opaque; the host formats it
  onUploadError: (error: unknown) => void
  readClipboardImage?: () => Promise<File | null>
  getPathForFile?: (file: File) => string
  onDragCancel?: (callback: () => void) => () => void
  store?: (file: File) => Promise<{ id: string; url: string }>
}

export function createComposerAttachments(
  input: ComposerAttachmentConfig & {
    capture: () => PromptTarget
    editor: () => HTMLElement | undefined
    focusEditor: () => void
    addPart: (part: ComposerPrompt[number]) => boolean
    setDraggingType: (type: "image" | "@mention" | "session" | null) => void
    shouldMentionPaste?: () => boolean
  },
) {
  const clearDrag = () => {
    input.setDraggingType(null)
  }

  const capture = () => {
    const prompt = input.capture()
    const editor = input.editor()

    if (!editor) return

    return { prompt, cursor: prompt.cursor() ?? cursorPosition(editor) }
  }

  // A composer without a draft scope owns its uploads itself.
  const fallbackScope = {}
  const scopeOf = (prompt = input.capture()) => prompt.scope ?? fallbackScope

  // Only a file explicitly requested on Send can repair a missing upload. A
  // paste, drop or ordinary same-name attachment must not retarget a mention.
  let missing: { part: PathAttachmentPart; dismiss: () => void; uploadID: string } | undefined

  const clearMissing = () => {
    missing?.dismiss()
    missing = undefined
  }

  onCleanup(clearMissing)

  type AddOptions = {
    picked?: boolean
    replace?: PathAttachmentPart
    clipboard?: boolean
    paste?: boolean
    snapshot?: { text: string; cursor: number }
  }

  const canMentionPaste = (target: NonNullable<ReturnType<typeof capture>>, mime: string, options?: AddOptions) => {
    if (!options?.paste || !mime.startsWith("image/")) return false

    if (input.shouldMentionPaste && !input.shouldMentionPaste()) return false

    if (!options.snapshot) return true
    const cursor = target.prompt.cursor() ?? target.cursor

    return inlineText(target.prompt.current()) === options.snapshot.text && cursor === options.snapshot.cursor
  }

  // Media the model reads natively travels inline with the prompt, so its bytes live in the draft
  // store. Everything else, including text, reaches the model as a path on the server that its
  // tools open; those bytes never enter the store, and never get base64-encoded into the request.
  const add = async (file: File, target = capture(), options?: AddOptions) => {
    if (!target) return false
    const mime = await attachmentMime(file)
    const destination = input.destination()

    const part = missing?.part

    if (
      options?.picked &&
      part &&
      part.filename === file.name &&
      part.mime === mime &&
      target.prompt.current().includes(part)
    ) {
      options = { ...options, replace: part }
    }

    if (native(mime, destination.input) && file.size <= MAX_INLINE_BYTES) return addInline(file, mime, target, options)
    const sourcePath = input.getPathForFile?.(file) || undefined

    if (destination.local && sourcePath)
      return addPath(target, file, mime, sourcePath, destination.server, options)

    const snapshot = options?.paste
      ? { text: inlineText(target.prompt.current()), cursor: target.prompt.cursor() ?? target.cursor }
      : undefined

    void stage(file, mime, target, destination, options ? { ...options, snapshot } : undefined)

    return true
  }

  const commitAttachment = (
    target: NonNullable<ReturnType<typeof capture>>,
    attachment: ImageAttachmentPart | PathAttachmentPart,
    options?: AddOptions,
  ) => {
    const current = target.prompt.current()
    const replace = options?.replace

    if (replace) {
      // An upload can finish after the user removed the old chip or edited the
      // draft. Preserve intervening edits and never resurrect a removed file.
      if (!current.includes(replace)) return
      const next = current.map((part) => (part === replace ? attachment : part))
      target.prompt.set(next, target.prompt.cursor())

      if (missing?.part === replace) clearMissing()

      return
    }

    const next = [...current, attachment]
    const cursor = target.prompt.cursor() ?? target.cursor

    if (canMentionPaste(target, attachment.mime, options)) {
      const inserted = insertAttachmentMention(next, cursor, attachment)
      target.prompt.set(inserted.prompt, inserted.cursor)

      return
    }

    target.prompt.set(next, cursor)
  }

  const addInline = async (
    file: File,
    mime: string,
    target: NonNullable<ReturnType<typeof capture>>,
    options?: AddOptions,
  ) => {
    const blob = input.store ? await input.store(file) : await createBlobReference(file)
    const sourcePath = input.getPathForFile?.(file) || undefined

    // Native clipboard images arrive with a fresh timestamped filename on every paste, so identical
    // clipboard content is matched on bytes alone.
    const existing = target.prompt
      .current()
      .find(
        (part): part is ImageAttachmentPart =>
          part.type === "image" &&
          part.blob.id === blob.id &&
          (sourcePath
            ? part.sourcePath === sourcePath
            : !part.sourcePath && (options?.clipboard || part.filename === file.name)),
      )

    if (existing) {
      if (canMentionPaste(target, existing.mime, options)) {
        const cursor = target.prompt.cursor() ?? target.cursor
        const inserted = insertAttachmentMention(target.prompt.current(), cursor, existing)
        target.prompt.set(inserted.prompt, inserted.cursor)

        return true
      }

      input.duplicate()

      return true
    }

    const attachment: ImageAttachmentPart = {
      type: "image",
      id: options?.replace?.id ?? uuid(),
      filename: file.name,
      sourcePath,
      mime,
      blob,
    }

    commitAttachment(target, attachment, options)

    return true
  }

  const addPath = (
    target: NonNullable<ReturnType<typeof capture>>,
    file: File,
    mime: string,
    path: string,
    server: string | undefined,
    options?: AddOptions,
  ) => {
    const existing = target.prompt
      .current()
      .find((part): part is PathAttachmentPart => part.type === "path" && part.path === path && part.server === server)

    if (existing) {
      if (canMentionPaste(target, existing.mime, options)) {
        const cursor = target.prompt.cursor() ?? target.cursor
        const inserted = insertAttachmentMention(target.prompt.current(), cursor, existing)
        target.prompt.set(inserted.prompt, inserted.cursor)

        return true
      }

      input.duplicate()

      return true
    }

    const part: PathAttachmentPart = {
      type: "path",
      id: options?.replace?.id ?? uuid(),
      filename: file.name,
      mime,
      path,
      server,
    }

    sources.set(part, file)
    commitAttachment(target, part, options)

    return true
  }

  const upload = (
    file: File,
    mime: string,
    prompt: PromptTarget,
    destination: AttachmentDestination,
    hint?: string,
    id = uuid(),
  ) =>
    uploads
      .track(
        { id, scope: scopeOf(prompt), filename: hint ?? file.name, mime, size: file.size },
        (report, signal) => destination.upload(file, report, signal),
      )
      .catch((error) => {
        input.onUploadError(error)

        return undefined
      })

  const stage = async (
    file: File,
    mime: string,
    target: NonNullable<ReturnType<typeof capture>>,
    destination: AttachmentDestination,
    options?: AddOptions,
  ) => {
    const hint = options?.replace && attachmentHints(target.prompt.current()).get(options.replace.id)
    // A second picker can open before the first upload settles. The upload
    // machine admits one attempt per ID and releases the ID on cancellation.
    const id = options?.replace && missing?.part === options.replace ? missing.uploadID : undefined
    const path = await upload(file, mime, target.prompt, destination, hint, id)

    if (path) addPath(target, file, mime, path, destination.server, options)
  }

  let disposed = false
  onCleanup(() => {
    disposed = true
  })

  // Switching servers alone must not transfer files. On Send, stage foreign
  // paths first and never submit a different draft if the user edits or leaves.
  const send = async (submit: () => void) => {
    const target = input.capture()
    const prompt = target.current()
    const destination = input.destination()
    const replacements = new Map<string, PathAttachmentPart>()
    const hints = attachmentHints(prompt)

    for (const part of prompt) {
      if (part.type !== "path" || !part.server || part.server === destination.server) continue
      const file = attachmentSource(part)

      if (!file) {
        const dismiss = input.onMissingSource?.(part.filename, hints.get(part.id))

        if (dismiss) missing = { part, dismiss, uploadID: uuid() }

        return
      }

      const path = await upload(file, part.mime, target, destination, hints.get(part.id))

      if (!path || disposed || target.current() !== prompt || input.destination().server !== destination.server) return
      const next = { ...part, path, server: destination.server }
      sources.set(next, file)
      replacements.set(part.id, next)
    }

    if (replacements.size) {
      if (uploads.forScope(scopeOf(target)).length) return
      const next = prompt.map((part) => (part.type === "path" ? (replacements.get(part.id) ?? part) : part))
      target.set(next, target.cursor())
    }

    submit()
  }

  // Callers start this without awaiting it, so a failure (for example a blob write on a full disk)
  // is reported through onError instead of escaping as an unhandled rejection.
  const addAttachments = (files: File[], target = capture(), options?: AddOptions) =>
    files
      .reduce(async (result, file) => {
        const previous = await result

        return (await add(file, target, options)) || previous
      }, Promise.resolve(false))
      .catch((error) => {
        input.onError(error)

        return false
      })

  const handlePaste = async (event: ClipboardEvent) => {
    const clipboardData = event.clipboardData

    if (!clipboardData) return
    const target = capture()

    if (!target) return
    event.preventDefault()
    event.stopPropagation()

    const files = Array.from(clipboardData.items).flatMap((item) => {
      if (item.kind !== "file") return []
      const file = item.getAsFile()

      return file ? [file] : []
    })

    if (files.length > 0) {
      await addAttachments(files, target, { paste: true })

      return
    }

    const plainText = clipboardData.getData("text/plain") ?? ""

    if (input.readClipboardImage && !plainText) {
      const file = await input.readClipboardImage()

      if (file && (await addAttachments([file], target, { clipboard: true, paste: true }))) return
    }

    if (!plainText) return
    const text = plainText.includes("\r") ? plainText.replace(/\r\n?/g, "\n") : plainText

    const put = () => {
      if (input.addPart({ type: "text", content: text, start: 0, end: 0 })) return true
      input.focusEditor()

      return input.addPart({ type: "text", content: text, start: 0, end: 0 })
    }

    if (text.includes("\n") || largePaste(text)) {
      put()

      return
    }

    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- probing for a deprecated browser API that some environments lack
    if (typeof document.execCommand === "function" && document.execCommand("insertText", false, text)) return
    put()
  }

  const sessionDestination = (event: DragEvent) => {
    const editor = input.editor()

    if (!editor?.isConnected || editor.closest("[inert]") || !(event.target instanceof Node)) return

    const area =
      editor.closest('[data-slot="session-chat-panel"], [data-component="new-session"]') ??
      editor.closest('[data-component="composer"]')

    return area?.contains(event.target) ? input.sessionServer?.() : undefined
  }

  const handleDrop = async (event: DragEvent) => {
    if (input.isDialogActive()) return
    event.preventDefault()
    clearDrag()

    if (event.dataTransfer?.types.includes(sessionDragType)) {
      const server = sessionDestination(event)
      const part = server && droppedSession(event.dataTransfer.getData(sessionDragType), server)

      if (part) {
        input.focusEditor()
        input.addPart(part)
      }

      return
    }

    const plainText =
      event.dataTransfer?.getData("text/plain") ||
      dragOutText(Array.from(event.dataTransfer?.files ?? []).map((file) => input.getPathForFile?.(file) ?? ""))

    if (plainText?.startsWith("file:")) {
      const path = plainText.slice("file:".length)
      input.focusEditor()
      input.addPart({ type: "file", path, content: `@${path}`, start: 0, end: 0 })

      return
    }

    const files = event.dataTransfer?.files

    if (files) await addAttachments(Array.from(files))
  }

  onMount(() => {
    const cancel = input.onDragCancel?.(clearDrag)

    if (cancel) onCleanup(cancel)
    makeEventListener(document, "dragover", (event) => {
      if (input.isDialogActive()) return
      event.preventDefault()

      if (event.dataTransfer?.types.includes(sessionDragType)) {
        const accepts = !!sessionDestination(event)

        if (accepts) event.dataTransfer.dropEffect = "copy"
        input.setDraggingType(accepts ? "session" : null)

        return
      }

      input.setDraggingType(dragType(event.dataTransfer))
    })
    makeEventListener(document, "dragend", clearDrag)
    makeEventListener(document, "dragleave", (event) => {
      if (!input.isDialogActive() && !event.relatedTarget) clearDrag()
    })
    makeEventListener(document, "keydown", (event) => {
      if (event.key === "Escape") clearDrag()
    })
    makeEventListener(document, "drop", handleDrop)
  })

  return {
    addAttachments,
    send,
    removed(id: string) {
      if (missing?.part.id === id) clearMissing()
    },
    handlePaste,
    handleDrop,
    /** Uploads still in flight for this composer; sending waits for them. */
    pending: () => uploads.forScope(scopeOf()),
    cancel: (id: string) => uploads.cancel(id),
    pick(fallback: (multiple: boolean) => void, done: () => void) {
      // A single recovery request owns one mention. Never race two same-name
      // picker results for that slot, or guess which file goes with which pill.
      const part = missing?.part
      const current = input.capture().current()
      const multiple = !part || !current.includes(part) || !attachmentHints(current).has(part.id)

      if (!input.picker) {
        fallback(multiple)

        return
      }

      void input
        .picker({ defaultPath: input.directory(), multiple }, (file) => add(file, capture(), { picked: true }))
        .then(done)
        .catch(input.onError)
    },
  }
}

// Files from the system and file rows from the workspace tree (which also carry a file URL) drop as attachments.
// A text selection carries neither, so dragging it shows no dropzone.
function dragType(data: DataTransfer | null) {
  if (draggingOut()) return "@mention"

  if (data?.types.includes("Files")) return "image"

  if (data?.types.includes("text/uri-list")) return "@mention"

  return null
}

const imageMimes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])

// The server rejects inline attachments above this size, so larger media takes the path route.
const MAX_INLINE_BYTES = 20 * 1024 * 1024

// Mirrors the media the server forwards to the model as message content.
function native(mime: string, input: AttachmentDestination["input"]) {
  if (imageMimes.has(mime)) return input.image

  if (mime === "application/pdf") return input.pdf

  return false
}

const imageExtensions = new Map([
  ["gif", "image/gif"],
  ["jpeg", "image/jpeg"],
  ["jpg", "image/jpeg"],
  ["png", "image/png"],
  ["webp", "image/webp"],
])

const textMimes = new Set([
  "application/json",
  "application/ld+json",
  "application/toml",
  "application/x-toml",
  "application/x-yaml",
  "application/xml",
  "application/yaml",
])

// Text-like files normalize to text/plain so the chip labels them as text; every other file keeps
// a binary type. Delivery is decided separately: native media inline, everything else by path.
async function attachmentMime(file: File) {
  const type = file.type.split(";", 1)[0]?.trim().toLowerCase() ?? ""

  if (imageMimes.has(type) || type === "application/pdf") return type
  const index = file.name.lastIndexOf(".")
  const suffix = index === -1 ? "" : file.name.slice(index + 1).toLowerCase()
  const fallback = imageExtensions.get(suffix) ?? (suffix === "pdf" ? "application/pdf" : undefined)

  if ((!type || type === "application/octet-stream") && fallback) return fallback

  if (type.startsWith("text/") || textMimes.has(type) || type.endsWith("+json") || type.endsWith("+xml")) {
    return "text/plain"
  }

  const binary = type || "application/octet-stream"
  const bytes = new Uint8Array(await file.slice(0, 4096).arrayBuffer())

  if (bytes.some((byte) => byte === 0)) return binary
  const control = bytes.filter((byte) => byte < 9 || (byte > 13 && byte < 32)).length

  if (bytes.length > 0 && control / bytes.length > 0.3) return binary

  return "text/plain"
}

function cursorPosition(editor: HTMLElement) {
  const selection = window.getSelection()

  if (!selection || selection.rangeCount === 0) return 0
  const range = selection.getRangeAt(0)

  if (!editor.contains(range.startContainer)) return 0
  const before = range.cloneRange()
  before.selectNodeContents(editor)
  before.setEnd(range.startContainer, range.startOffset)

  return before.toString().replace(/\u200B/g, "").length
}

function inlineText(prompt: ComposerPrompt) {
  return prompt.map((part) => (isAttachment(part) ? "" : part.content)).join("")
}

function largePaste(text: string) {
  if (text.length >= 8000) return true

  return text.split("\n").length - 1 >= 120
}
