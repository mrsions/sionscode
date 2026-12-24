import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { Menu } from "@opencode/ui/menu"
import { Tooltip } from "@opencode/ui/tooltip"
import { showToast } from "@opencode/ui/toast"
import type { ArtifactKind } from "@opencode/util/artifact"
import { getDirectory, getFilename } from "@opencode/util/path"
import { useMarkdown } from "@opencode/session-ui/context/markdown"
import { builtinContext } from "@opencode/plugin/gui/builtin"
import { OfficeDocument } from "../microsoft-office/contract"
import { bytesFromContent } from "./artifact"
import { activeJob, transition, type ExportState } from "./export-machine"
import { createKeyed, usePanel, usePlugin, type FileContent, type MountedSession, type SessionScreen } from "@opencode/plugin/gui"
import { current, useShared } from "./context"
import { FileName } from "./label"
import { OpenInAppMenuItemsV2, useOpenInApp } from "./open-in-app"
import { fileTabFolders, resolveOpenInAppPath } from "./path"

export function ArtifactToolbar(props: {
  session: MountedSession
  screen: SessionScreen
  path: string
  text?: string
  mode: "preview" | "source"
  onModeChange?: (mode: "preview" | "source") => void
  meta: string[]
  content: FileContent
  kind: ArtifactKind | "binary"
}) {
  const ctx = usePlugin()
  const shared = useShared()
  const panel = usePanel()
  const folders = createMemo(() => fileTabFolders(props.screen.file, panel.open()))
  const folder = () => folders().get(props.path)
  const [store, setStore] = createStore({ open: false })
  const path = () => resolveOpenInAppPath(props.screen.file.root, props.path)

  const directory = () => {
    const root = props.screen.file.root.replace(/[/\\]+$/, "")
    const relative = root && props.path.startsWith(root + "/") ? props.path.slice(root.length + 1) : props.path

    return /[/\\]/.test(relative) ? getDirectory(relative) : ""
  }

  const office = ctx.use(OfficeDocument)
  const markdown = useMarkdown()

  const source = createMemo(() => {
    if (!builtinContext(ctx).layout.documentExport()) return
    const type = props.kind

    if (type === "markdown" || type === "html") return { type, text: props.content.content } as const
    const provider = current(office())

    if (provider && (type === "document" || type === "spreadsheet")) {
      const content = props.content

      return { type, render: (signal: AbortSignal) => provider.render(type, bytesFromContent(content), signal) }
    }
  })

  const [job, setJob] = createSignal<ExportState>({ type: "idle" })
  const busy = () => !!activeJob(job())
  createKeyed(source, () => {
    onCleanup(() => activeJob(job())?.abort())
  })
  onCleanup(() => {
    activeJob(job())?.abort()
    setJob(transition(job(), { type: "dispose" }))
  })

  const run = async (format: "html" | "pdf" | "print") => {
    const input = source()

    if (!input || busy()) return
    const controller = new AbortController()
    const signal = controller.signal
    setJob(transition(job(), { type: "start", job: controller }))
    const timeout = window.setTimeout(() => controller.abort(new DOMException("", "TimeoutError")), 120_000)
    const name = getFilename(props.path)
    const dir = directory()

    const execute = async () => {
      const { exportDocument } = await import("./export-document")
      signal.throwIfAborted()
      await exportDocument({ input, format, name, dir, readImage: markdown?.readImage, signal })
    }

    // Imports and canvas rendering cannot be interrupted. Release the toolbar even if they stall.
    const cancelled = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })

    try {
      await Promise.race([execute(), cancelled])
    } catch {
      if (!ctx.signal.aborted && (!signal.aborted || signal.reason?.name === "TimeoutError")) {
        showToast({ variant: "error", title: ctx.t("export.failed") })
      }
    } finally {
      clearTimeout(timeout)
      setJob(transition(job(), { type: "finish", job: controller }))
    }
  }

  const apps = useOpenInApp({
    get session() {
      return props.session
    },
    path,
  })

  const browser = () => {
    if (props.kind !== "html") return
    const pane = current(shared.browser())

    return pane?.canOpen(props.session, props.path) ? pane : undefined
  }

  const modeLabel = () => ctx.t(props.mode === "preview" ? "view.viewSource" : "view.viewPreview")
  const toggleMode = () => props.onModeChange?.(props.mode === "preview" ? "source" : "preview")

  const failed = () => {
    if (ctx.signal.aborted) return
    showToast({ variant: "error", title: ctx.t("common.requestFailed") })
  }

  const copy = (text: string) => {
    void ctx.system
      .copy(text)
      .then(() => {
        if (ctx.signal.aborted) return
        showToast({ variant: "success", title: ctx.t("common.copied") })
      })
      .catch(failed)
  }

  return (
    <div data-slot="artifact-toolbar" data-menu-open={store.open || undefined}>
      <div data-slot="artifact-filename" dir="ltr" title={props.path} data-duplicate={folder() ? "" : undefined}>
        <Show when={directory() || folder()}>
          <span data-slot="artifact-filename-directory">
            <Show
              when={folder()}
              fallback={
                <>
                  <bdi>{directory().slice(0, -1)}</bdi>/
                </>
              }
            >
              {(name) => <FileName name={name()} />}
            </Show>
          </span>
        </Show>
        <FileName slot="artifact-filename-name" name={getFilename(props.path)} />
      </div>
      <div data-slot="artifact-toolbar-trailing">
        <div data-slot="artifact-metadata">
          <For each={props.meta}>
            {(item, index) => (
              <>
                <Show when={index() > 0}>
                  <span aria-hidden>·</span>
                </Show>
                <bdi class="truncate" title={item}>
                  {item}
                </bdi>
              </>
            )}
          </For>
        </div>
        <div data-slot="artifact-toolbar-actions">
          <Show when={props.onModeChange}>
            <Tooltip value={modeLabel()}>
              <IconButton
                data-slot="artifact-mode-toggle"
                variant="ghost-muted"
                size="large"
                aria-label={modeLabel()}
                onClick={toggleMode}
                icon={<Icon name={props.mode === "preview" ? "outline-code-brackets" : "eye"} size="normal" />}
              />
            </Tooltip>
          </Show>
          <Show when={props.text !== undefined}>
            <Tooltip value={ctx.t("view.copyContent")}>
              <IconButton
                variant="ghost-muted"
                size="large"
                aria-label={ctx.t("view.copyContent")}
                onClick={() => copy(props.text ?? "")}
                icon={<Icon name="copy" size="normal" />}
              />
            </Tooltip>
          </Show>
          <Show when={busy()}>
            <span role="status" class="truncate text-12-regular">
              {ctx.t("export.busy")}
            </span>
          </Show>
          <Menu gutter={0} placement="bottom-end" open={store.open} onOpenChange={(open) => setStore("open", open)}>
            <Menu.Trigger
              as={IconButton}
              variant="ghost-muted"
              size="large"
              aria-label={ctx.t("view.actions")}
              icon={<Icon name="outline-dots" size="normal" />}
            />
            <Menu.Portal>
              <Menu.Content class="artifact-actions-menu">
                <Show when={props.text !== undefined}>
                  <Menu.Item
                    onSelect={() => {
                      void ctx.system.save({ name: getFilename(props.path), content: props.text ?? "" }).catch(failed)
                    }}
                  >
                    {ctx.t("view.download")}
                  </Menu.Item>
                </Show>
                <Show when={source()}>
                  <Menu.Item disabled={busy()} onSelect={() => void run("pdf")}>
                    {ctx.t("export.pdf")}
                  </Menu.Item>
                  <Menu.Item disabled={busy()} onSelect={() => void run("html")}>
                    {ctx.t("export.html")}
                  </Menu.Item>
                  <Menu.Item disabled={busy()} onSelect={() => void run("print")}>
                    {ctx.t("export.print")}
                  </Menu.Item>
                  <Menu.Separator />
                </Show>

                <Show when={props.onModeChange}>
                  <Menu.Item onSelect={toggleMode}>{modeLabel()}</Menu.Item>
                </Show>
                <Show when={browser()}>
                  {(pane) => (
                    <Menu.Item onSelect={() => pane().openFile(props.session, props.path)}>
                      {ctx.t("view.openInBrowser")}
                    </Menu.Item>
                  )}
                </Show>
                <Show when={apps.canOpen()}>
                  <Menu.Item onSelect={() => apps.openPath("finder", path(), true)} disabled={apps.opening()}>
                    {ctx.t("view.reveal", { app: apps.options()[0].label })}
                  </Menu.Item>
                </Show>
                <Menu.Item onSelect={() => copy(path())}>{ctx.t("open.copyPath")}</Menu.Item>
                <Show when={apps.canOpen() && props.kind !== "audio" && props.kind !== "video"}>
                  <Menu.Sub>
                    <Menu.SubTrigger disabled={apps.opening()}>{ctx.t("open.in")}</Menu.SubTrigger>
                    <Menu.Portal>
                      <Menu.SubContent class="open-in-app-v2-menu">
                        <OpenInAppMenuItemsV2 state={apps} copyPath={false} close={() => setStore("open", false)} />
                      </Menu.SubContent>
                    </Menu.Portal>
                  </Menu.Sub>
                </Show>
              </Menu.Content>
            </Menu.Portal>
          </Menu>
        </div>
      </div>
    </div>
  )
}
