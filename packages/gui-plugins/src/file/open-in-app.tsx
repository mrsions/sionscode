import { useContextMenuContext } from "@kobalte/core/context-menu"
import { useMenuContext } from "@kobalte/core/menu"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import { createMemo, createSignal, For, onCleanup, Show, type JSX, type ParentProps } from "solid-js"
import { AppIcon } from "@opencode/ui/app-icon"
import { Icon } from "@opencode/ui/icon"
import { Menu } from "@opencode/ui/menu"
import { Loader } from "@opencode/ui/loader"
import { SplitButton, SplitButtonAction, SplitButtonMenuTrigger } from "@opencode/ui/split-button"
import { showToast } from "@opencode/ui/toast"
import { Tooltip } from "@opencode/ui/tooltip"
import {
  createKeyed,
  usePlugin,
  type Context,
  type OS,
  type MountedSession,
  type SessionScreen,
} from "@opencode/plugin/gui"
import { getFilename } from "@opencode/util/path"
import type { OpenApp } from "./apps"
import { useShared } from "./context"

const MAC_OPEN_APPS = [
  { id: "vscode", label: "open.app.vscode", icon: "vscode", openWith: "Visual Studio Code" },
  { id: "cursor", label: "open.app.cursor", icon: "cursor", openWith: "Cursor" },
  { id: "zed", label: "open.app.zed", icon: "zed", openWith: "Zed" },
  { id: "textmate", label: "open.app.textmate", icon: "textmate", openWith: "TextMate" },
  { id: "antigravity", label: "open.app.antigravity", icon: "antigravity", openWith: "Antigravity" },
  { id: "terminal", label: "open.app.terminal", icon: "terminal", openWith: "Terminal" },
  { id: "iterm2", label: "open.app.iterm2", icon: "iterm2", openWith: "iTerm" },
  { id: "ghostty", label: "open.app.ghostty", icon: "ghostty", openWith: "Ghostty" },
  { id: "warp", label: "open.app.warp", icon: "warp", openWith: "Warp" },
  { id: "xcode", label: "open.app.xcode", icon: "xcode", openWith: "Xcode" },
  { id: "android-studio", label: "open.app.androidStudio", icon: "android-studio", openWith: "Android Studio" },
  { id: "sublime-text", label: "open.app.sublimeText", icon: "sublime-text", openWith: "Sublime Text" },
] as const

const WINDOWS_OPEN_APPS = [
  { id: "vscode", label: "open.app.vscode", icon: "vscode", openWith: "code" },
  { id: "cursor", label: "open.app.cursor", icon: "cursor", openWith: "cursor" },
  { id: "zed", label: "open.app.zed", icon: "zed", openWith: "zed" },
  { id: "powershell", label: "open.app.powershell", icon: "powershell", openWith: "powershell" },
  { id: "windows-terminal", label: "open.app.windowsTerminal", icon: "windows-terminal", openWith: "wt" },
  { id: "sublime-text", label: "open.app.sublimeText", icon: "sublime-text", openWith: "Sublime Text" },
] as const

const LINUX_OPEN_APPS = [
  { id: "vscode", label: "open.app.vscode", icon: "vscode", openWith: "code" },
  { id: "cursor", label: "open.app.cursor", icon: "cursor", openWith: "cursor" },
  { id: "zed", label: "open.app.zed", icon: "zed", openWith: "zed" },
  { id: "sublime-text", label: "open.app.sublimeText", icon: "sublime-text", openWith: "Sublime Text" },
] as const

function openAppsForOS(os: OS) {
  if (os === "macos") return MAC_OPEN_APPS

  if (os === "windows") return WINDOWS_OPEN_APPS

  return LINUX_OPEN_APPS
}

// File manager names match the host's project menus.
function fileManagerApp(os: OS | undefined) {
  if (os === "macos") return { label: "open.finder", icon: "finder" } as const

  if (os === "windows") return { label: "open.fileExplorer", icon: "file-explorer" } as const

  // Web launches through a local bridge, so the server OS doesn't identify the user's file manager.
  const windows = !os && navigator.platform.startsWith("Win")

  return { label: "open.fileManager", icon: windows ? "file-explorer" : "folder" } as const
}

// A rejection's reason: usually an Error, else whatever the platform rejected with.
const showRequestError = (ctx: Context, err: Error | string) => {
  showToast({
    variant: "error",
    title: ctx.t("common.requestFailed"),
    description: err instanceof Error ? err.message : String(err),
  })
}

export function useOpenInApp(input: { session: MountedSession; path: () => string }) {
  const ctx = usePlugin()
  const desktop = ctx.desktop
  const shared = useShared()

  const apps = createMemo(() => openAppsForOS(desktop?.os ?? "linux"))
  const fileManager = createMemo(() => fileManagerApp(desktop?.os))

  // Asks the desktop which of the OS's apps are installed; each app lists once its own check answers.
  createKeyed(
    () => desktop && apps(),
    (list) => shared.openInApp.check(list.map((app) => app.openWith)),
  )

  const options = createMemo(() => {
    return [
      { id: "finder", label: ctx.t(fileManager().label), icon: fileManager().icon },
      { id: "default", label: ctx.t("open.default"), icon: "outline-square-arrow" },
      ...apps()
        .filter((app) => shared.openInApp.installed(app.openWith))
        .map((app) => ({ ...app, label: ctx.t(app.label) })),
    ] as const
  })

  const available = (target: string) =>
    !target.startsWith("skill://") &&
    !target.startsWith("/builtin/") &&
    (input.session.server.nativePaths?.available(target, input.session.location?.workspaceID) ??
      (!!desktop && input.session.server.local))

  const canOpen = () => available(input.path())

  const current = createMemo(
    () =>
      options().find((o) => o.id === shared.app?.current()) ??
      options()[0] ??
      ({ id: "finder", label: fileManager().label, icon: fileManager().icon } as const),
  )

  const opening = () => shared.openInApp.opening()

  const selectApp = (app: OpenApp) => {
    if (!options().some((item) => item.id === app)) return
    shared.app?.set(app)
  }

  const openPath = (app: OpenApp, target = input.path(), reveal = false) => {
    if (!available(target)) return

    const item = options().find((o) => o.id === app)
    const openWith = item && "openWith" in item ? item.openWith : undefined

    shared.openInApp.launch({
      app,
      target,
      openWith,
      reveal: reveal && app === "finder",
      server: input.session.server.nativePaths ? input.session.server.id : undefined,
      workspaceID: input.session.location?.workspaceID,
    })
  }

  const copyPath = (target = input.path()) => {
    if (!target) return
    ctx.system
      .copy(target)
      .then(() => {
        showToast({
          variant: "success",
          // Solid resolves JSX accessors under the toast's render owner, not this imperative call site.
          // SAFETY: the toast inserts `icon` as a child, and Solid's insert renders a function child as an accessor.
          // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- see SAFETY above
          icon: (() => <Icon name="circle-check" />) as unknown as JSX.Element,
          title: ctx.t("common.copied"),
          description: target,
        })
      })
      .catch((err) => showRequestError(ctx, err))
  }

  return {
    canOpen,
    available,
    opening,
    current,
    options,
    openPath,
    selectApp,
    copyPath,
  }
}

type OpenInAppState = ReturnType<typeof useOpenInApp>

function openIcon(id: ReturnType<OpenInAppState["current"]>["icon"], className?: string) {
  if (id === "folder" || id === "outline-square-arrow") return <Icon name={id} class={className} />

  return <AppIcon id={id} class={className} />
}

export function OpenInAppMenuItem(props: { session: MountedSession }) {
  const ctx = usePlugin()

  const state = useOpenInApp({
    get session() {
      return props.session
    },
    path: () => props.session.directory,
  })

  return (
    <Show when={state.canOpen() && state.current().id !== "finder"}>
      <Menu.Item disabled={state.opening()} onSelect={() => state.openPath(state.current().id)}>
        {openIcon(state.current().icon, "size-3.5 shrink-0")}
        {ctx.t("open.ariaLabel", { app: state.current().label })}
      </Menu.Item>
    </Show>
  )
}

export default function OpenInAppButton(props: { session: MountedSession; screen: SessionScreen }) {
  const ctx = usePlugin()
  const directory = () => props.screen.file.root

  const state = useOpenInApp({
    get session() {
      return props.session
    },
    path: directory,
  })

  const [menu, setMenu] = createSignal(false)

  return (
    <Show when={directory() && state.canOpen()}>
      <SplitButton class="session-review-v2-open-in-app" onPointerDown={(event) => event.stopPropagation()}>
        <Tooltip
          placement="bottom"
          value={ctx.t("open.ariaLabel", { app: state.current().label })}
          class="flex items-center"
        >
          <SplitButtonAction
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation()

              if (state.opening()) return
              state.openPath(state.current().id)
            }}
            disabled={state.opening()}
            aria-label={ctx.t("open.ariaLabel", { app: state.current().label })}
          >
            <Show when={state.opening()} fallback={openIcon(state.current().icon, "size-4")}>
              <Loader class="size-3.5" />
            </Show>
          </SplitButtonAction>
        </Tooltip>
        <Menu gutter={4} modal={false} placement="bottom-end" open={menu()} onOpenChange={setMenu}>
          <Menu.Trigger
            as={SplitButtonMenuTrigger}
            disabled={state.opening()}
            aria-label={ctx.t("open.menu")}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <Icon name="chevron-down" />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content class="open-in-app-v2-menu">
              <OpenInAppMenuItemsV2 state={state} close={() => setMenu(false)} />
            </Menu.Content>
          </Menu.Portal>
        </Menu>
      </SplitButton>
    </Show>
  )
}

export function OpenInAppMenuItemsV2(props: {
  state: OpenInAppState
  path?: () => string
  reveal?: boolean
  selection?: boolean
  copyPath?: boolean
  close?: () => void
}) {
  const ctx = usePlugin()
  const path = () => props.path?.()

  const disabled = () => {
    const target = path()

    return props.state.opening() || (target !== undefined && !props.state.available(target))
  }

  return (
    <>
      <Menu.Group>
        <Menu.GroupLabel>{ctx.t("open.in")}</Menu.GroupLabel>
        <Show
          when={props.selection !== false}
          fallback={
            <For each={props.state.options()}>
              {(option) => (
                <Menu.Item
                  disabled={disabled()}
                  onSelect={() => {
                    props.state.selectApp(option.id)
                    props.close?.()
                    props.state.openPath(option.id, path(), props.reveal)
                  }}
                >
                  {openIcon(option.icon)}
                  {option.label}
                </Menu.Item>
              )}
            </For>
          }
        >
          <Menu.RadioGroup
            value={props.state.current().id}
            onChange={(value) => {
              const option = props.state.options().find((item) => item.id === value)

              if (option) props.state.selectApp(option.id)
            }}
          >
            <For each={props.state.options()}>
              {(option) => (
                <Menu.RadioItem
                  value={option.id}
                  closeOnSelect
                  disabled={disabled()}
                  onSelect={() => {
                    props.state.selectApp(option.id)
                    props.close?.()
                    props.state.openPath(option.id, path(), props.reveal)
                  }}
                >
                  {openIcon(option.icon)}
                  {option.label}
                </Menu.RadioItem>
              )}
            </For>
          </Menu.RadioGroup>
        </Show>
      </Menu.Group>
      <Show when={props.copyPath !== false}>
        <Menu.Separator />
        <Menu.Item
          onSelect={() => {
            props.close?.()
            props.state.copyPath(path())
          }}
        >
          <Icon name="copy" class="text-icon-weak" />
          {ctx.t("open.copyPath")}
        </Menu.Item>
      </Show>
    </>
  )
}

// Measure with the menu's actual font and wrapping. Only shorten names that
// overflow the three lines, keeping both ends without splitting a grapheme.
function fitMenuFilename(label: HTMLElement, name: string) {
  if (label.textContent !== name) label.textContent = name

  if (label.scrollHeight <= label.clientHeight) return

  const parts =
    "Segmenter" in Intl
      ? Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(name), (part) => part.segment)
      : Array.from(name)

  const shorten = (count: number) => parts.slice(0, count).join("") + "…" + parts.slice(-count).join("")
  let low = 1
  let high = Math.floor((parts.length - 1) / 2)

  while (low < high) {
    const count = Math.ceil((low + high) / 2)
    label.textContent = shorten(count)

    if (label.scrollHeight <= label.clientHeight) low = count
    else high = count - 1
  }

  label.textContent = shorten(low)
}

type KeyboardAnchor = { x: number; y: number; gutter: number; clipped: boolean }

export function OpenInAppContextMenuV2(
  props: ParentProps<{
    state?: OpenInAppState
    resolvePath: (event: MouseEvent) => string | undefined
    keyboardAnchor?: (row: HTMLElement) => KeyboardAnchor | undefined
    watchTarget?: (row: HTMLElement, dismiss: () => void) => void
    /** Keeps the trigger within its container, for content that clips its own rows rather than scrolling sideways. */
    fit?: boolean
  }>,
) {
  const state = props.state

  if (!state) return props.children
  const [open, setOpen] = createSignal(false)
  const [path, setPath] = createSignal("")
  const [anchor, setAnchor] = createSignal<KeyboardAnchor>()
  const [filename, setFilename] = createSignal<string>()
  let target: { row: HTMLElement; item?: string; keyboard: boolean } | undefined

  const clearHover = () => {
    if (!target) return
    setAnchor(undefined)
    setFilename(undefined)
    delete target.row.dataset.itemContextHover
    target = undefined
  }

  onCleanup(clearHover)

  const closeMenu = () => {
    setOpen(false)
    clearHover()
  }

  // The overlay sees only the shadow host. Restore the original tree button
  // before focus rescue falls back to the filter, unless the row was recycled.
  const restore = (source: NonNullable<typeof target>, visible: boolean) => {
    const { row, item } = source

    if (!item || !row.isConnected || row.dataset.itemPath !== item) return
    row.focus({ preventScroll: true, focusVisible: visible })
  }

  const Items = () => {
    const menu = useMenuContext()
    const context = useContextMenuContext()
    createKeyed(
      () => menu.isOpen() && path(),
      () => {
        const source = target

        if (!source) return
        const point = anchor()

        if (point) context.setAnchorRect({ x: point.x, y: point.y })

        props.watchTarget?.(source.row, () => {
          const focused = menu.contentRef()?.contains(document.activeElement)
          menu.close()

          if (focused) restore(source, false)
        })
      },
    )

    return <OpenInAppMenuItemsV2 state={state} path={path} reveal selection={false} close={closeMenu} />
  }

  return (
    <Show when={state.options().length > 0} fallback={props.children}>
      <Menu.Context
        modal={false}
        placement={anchor() ? "bottom" : undefined}
        gutter={anchor()?.gutter}
        shift={anchor() ? 0 : undefined}
        onOpenChange={(next) => {
          setOpen(next)

          if (!next) clearHover()
        }}
      >
        <Menu.Context.Trigger
          as="div"
          class="h-full w-full flex flex-col min-h-0 flex-1"
          classList={{ "min-w-max": !props.fit, "min-w-0": props.fit }}
          data-slot="file-tree-v2-context-trigger"
          data-context-menu-open={open() ? "" : undefined}
          on:contextmenu={{
            capture: true,
            handleEvent(event: MouseEvent) {
              clearHover()
              const next = props.resolvePath(event)

              if (!next || !state.available(next)) {
                closeMenu()
                event.preventDefault()
                event.stopPropagation()

                return
              }

              for (const row of event.composedPath()) {
                if (
                  row instanceof HTMLElement &&
                  (row.dataset.type === "item" || row.dataset.slot === "file-tree-v2-row")
                ) {
                  target = { row, item: row.dataset.itemPath, keyboard: event.button !== 2 }

                  if (target.item) {
                    const point = target.keyboard ? props.keyboardAnchor?.(row) : undefined
                    setAnchor(point)

                    if (!target.keyboard || point?.clipped) setFilename(getFilename(target.item))
                  }

                  row.dataset.itemContextHover = "true"
                  break
                }
              }

              setPath(next)
            },
          }}
        >
          {props.children}
        </Menu.Context.Trigger>
        <Menu.Context.Portal>
          <Menu.Context.Content
            class="open-in-app-v2-menu"
            aria-label={filename()}
            onEscapeKeyDown={() => {
              if (target) restore(target, target.keyboard)
            }}
          >
            <Show when={filename()} keyed>
              {(name) => (
                <bdi
                  ref={(label) => createResizeObserver(label, () => fitMenuFilename(label, name))}
                  dir="auto"
                  title={name}
                  class="mx-3 mt-2 max-w-[min(20rem,70vw)] line-clamp-3 whitespace-pre-wrap text-12-medium text-text-strong [overflow-wrap:anywhere]"
                >
                  {name}
                </bdi>
              )}
            </Show>
            <Items />
          </Menu.Context.Content>
        </Menu.Context.Portal>
      </Menu.Context>
    </Show>
  )
}
