import { getDirectory, getFilename } from "@opencode/util/path"
import { FileIcon } from "@opencode/ui/file-icon"
import { Button } from "@opencode/ui/button"
import { Dialog, DialogBody } from "@opencode/ui/dialog"
import { Keybind } from "@opencode/ui/keybind"
import { Tooltip } from "@opencode/ui/tooltip"
import { SearchHighlight, SearchList, type SearchListHandle, type SearchListRow } from "@opencode/ui/search-list"
import { createMemo, createSignal, Match, onCleanup, Show, Switch } from "solid-js"
import { createStore } from "solid-js/store"
import { createMediaQuery } from "@solid-primitives/media"
import { useWebInteractions } from "@/settings/web-interactions"
import { formatKeybindParts } from "@/shell/commands/command"
import { useLanguage } from "@/runtime/i18n/language"
import { useTabs } from "@/shell/tabs/tabs"
import { ActivityRing } from "@opencode/ui/activity-ring"
import { Loader } from "@opencode/ui/loader"
import { SessionTabAvatarView } from "@/shell/layout/session-tab-avatar"
import { useSessionTabAvatarState } from "@/shell/layout/project-avatar-state"
import type { ServerConnection } from "@/runtime/server/registry"
import { getRelativeTime } from "@/shell/time"
import { createCommandPaletteFileEntry, createCommandPaletteModel, type CommandPaletteEntry } from "./palette"
import { createCommandPaletteSearch, matchesCommandPaletteEntry } from "./search"
import "./dialog.css"
import "../palette-menu.css"

export { matchesCommandPaletteEntry }

function groupKey(entry: CommandPaletteEntry) {
  return entry.type === "session" ? "session" : `${entry.type}:${entry.category}`
}

export function DialogCommandPalette() {
  const palette = createCommandPaletteModel()
  const file = palette.file

  const items = (q: string) => {
    if (!q) return [...palette.preferredCommandEntries(), ...palette.recentFileEntries(), ...palette.sessions.items("")]

    return [
      ...palette.commandEntries().filter((entry) => matchesCommandPaletteEntry(entry, q)),
      ...palette.sessions.items(q),
      ...palette.settings.items(q),
    ]
  }

  const fileSources = file
    ? [
        async (query: string, signal: AbortSignal) => {
          if (!query) return palette.recentFileEntries()
          const files = await file.searchFiles(query, { signal, throwOnError: true })
          const category = palette.language.t("palette.group.files")

          return files.map((path) => createCommandPaletteFileEntry(path, category))
        },
      ]
    : []

  return (
    <CommandPaletteView
      placeholder={palette.language.t(file ? "palette.search.placeholder" : "palette.search.placeholder.home")}
      compactPlaceholder={[
        ...(file ? [palette.language.t("palette.group.files")] : []),
        palette.language.t("palette.group.commands"),
        palette.language.t("home.sessions.search.sessions"),
      ].join(" · ")}
      items={items}
      sources={[...palette.sessions.sources, ...fileSources]}
      fileSourceIndex={file ? palette.sessions.sources.length : undefined}
      highlight={palette.highlight}
      select={palette.select}
      close={palette.close}
    />
  )
}

// Late results can move a different row under the finger before the browser dispatches click.
function createPaletteTouch(items: () => CommandPaletteEntry[]) {
  const [held, setHeld] = createSignal<CommandPaletteEntry[]>()
  const displayed = () => held() ?? items()
  let timer: ReturnType<typeof setTimeout> | undefined

  function release() {
    clearTimeout(timer)
    setHeld(undefined)
  }

  onCleanup(() => clearTimeout(timer))

  return {
    displayed,
    holding: () => held() !== undefined,
    release,
    events: {
      onPointerDown(event: PointerEvent) {
        if (event.pointerType !== "touch" || !event.isPrimary) return
        clearTimeout(timer)
        setHeld(displayed())
      },
      onPointerCancel: release,
      onPointerUp(event: PointerEvent) {
        if (event.pointerType !== "touch" || !event.isPrimary) return
        // A tap that stops momentum has no click. Only unfreeze after the delayed click window.
        timer = setTimeout(release, 350)
      },
    },
  }
}

export function CommandPaletteView(props: {
  placeholder: string
  compactPlaceholder?: string
  items: (query: string) => CommandPaletteEntry[]
  sources: ((query: string, signal: AbortSignal) => Promise<CommandPaletteEntry[]>)[]
  fileSourceIndex?: number
  highlight: (item: CommandPaletteEntry | undefined) => void
  select: (item: CommandPaletteEntry | undefined) => void
  close: () => void
  /** The row whose selection is still in progress, such as an archived session being restored. */
  busyEntryID?: string
  unhide?: (entry: CommandPaletteEntry) => (() => void) | undefined
  /** Drops the heading of a list that only ever has one category. */
  bare?: boolean
}) {
  const language = useLanguage()
  const tabs = useTabs()
  const enabled = useWebInteractions()
  const touch = createMediaQuery("(pointer: coarse), (max-width: 767px)")
  const touchActions = () => touch() && enabled("mobilePaletteActions")
  const [store, setStore] = createStore({ query: "" })

  const openSessions = createMemo(
    () => new Set(tabs.store.flatMap((tab) => (tab.type === "session" ? [`${tab.server}\0${tab.sessionId}`] : []))),
  )

  const sessionOpen = (entry: CommandPaletteEntry) =>
    !!entry.server && !!entry.sessionID && openSessions().has(`${entry.server}\0${entry.sessionID}`)

  const search = createCommandPaletteSearch({
    query: () => store.query,
    items: props.items,
    sources: props.sources,
    open: sessionOpen,
  })

  const press = createPaletteTouch(search.items)

  // The retry footer can shift a row under a finger just like newly arrived results.
  const fileFailure = createMemo<"timeout" | "error" | undefined>((previous) => {
    if (press.holding()) return previous

    if (props.fileSourceIndex === undefined) return

    return search.failure(props.fileSourceIndex)
  })

  let list: SearchListHandle<CommandPaletteEntry> | undefined

  return (
    <Dialog
      class="command-palette command-palette-compact"
      containerClass="command-palette-container"
      classList={{
        "command-palette-bare": props.bare || (touchActions() && !!fileFailure()),
        "command-palette-touch": touchActions(),
      }}
      size="large"
      fit
    >
      <DialogBody class="command-palette-body">
        <SearchList
          ref={(handle) => (list = handle)}
          query={store.query}
          onQuery={(query) => {
            press.release()
            setStore("query", query)
          }}
          clearable={touchActions()}
          trailing={
            <Show when={touchActions()}>
              <Button
                variant="ghost-muted"
                class="h-11 min-w-11 px-1 focus-visible:-outline-offset-2"
                onClick={props.close}
              >
                {language.t("common.cancel")}
              </Button>
            </Show>
          }
          anchorKeyboardSelection
          revealBeforeSelect
          placeholder={touchActions() ? (props.compactPlaceholder ?? props.placeholder) : props.placeholder}
          inputLabel={props.placeholder}
          label={props.placeholder}
          items={press.displayed()}
          key={(entry) => entry.id}
          section={groupKey}
          header={(entry) => entry.category || undefined}
          footer={
            fileFailure() && (
              <div class="command-palette-file-error flex items-center justify-between gap-2">
                <span role="status">
                  {language.t(fileFailure() === "timeout" ? "palette.files.timeout" : "palette.files.failed")}
                </span>
                <Show when={touchActions()}>
                  <Button
                    variant="outline"
                    class="h-11 min-w-11 shrink-0"
                    onClick={() => {
                      if (props.fileSourceIndex === undefined) return
                      list?.focus()
                      search.retry(props.fileSourceIndex)
                    }}
                  >
                    {language.t("common.retry")}
                  </Button>
                </Show>
              </div>
            )
          }
          empty={
            <div
              class="grid place-self-stretch place-items-center"
              {...press.events}
              onMouseDown={(event) => event.preventDefault()}
              onClick={press.release}
            >
              {/* Results held until the end of a tap are still pending for the reader. */}
              {search.loading() || search.items().length > 0
                ? language.t("common.loading")
                : search.failed()
                  ? language.t("common.requestFailed")
                  : language.t("palette.empty")}
            </div>
          }
          onActive={props.highlight}
          onSelect={(item) => {
            press.release()
            const current = search.items().find((entry) => entry.id === item.id)

            if (current) props.select(current)
          }}
          onClose={props.close}
        >
          {(item, row) => {
            const entry = () => (
              <PaletteRow
                row={row}
                touch={press.events}
                item={item()}
                language={language}
                sessionOpen={sessionOpen(item())}
                busy={props.busyEntryID === item().id}
              />
            )

            return (
              <Show when={props.unhide?.(item())} fallback={entry()}>
                {(unhide) => (
                  <div class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1">
                    {entry()}
                    <Button size="small" variant="ghost-muted" onClick={() => unhide()()}>
                      {language.t("sidebar.recent.unhide")}
                    </Button>
                  </div>
                )}
              </Show>
            )
          }}
        </SearchList>
      </DialogBody>
    </Dialog>
  )
}

// Allow breaks at folder boundaries without adding characters to the path or splitting the search query.
function wrapDirectory(text: string) {
  return text.split("/").map((part, i) => (i ? ["/", <wbr />, part] : part))
}

// Keep numbers in reading order even when the search highlight splits a date
// after an RTL filename stem. Isolate digits without changing the matched text.
function wrapNumbers(text: string) {
  return text.split(/([0-9]+)/).map((part, i) => (i % 2 ? <bdi dir="ltr">{part}</bdi> : part))
}

function PaletteRow(props: {
  row: SearchListRow
  touch: ReturnType<typeof createPaletteTouch>["events"]
  item: CommandPaletteEntry
  language: ReturnType<typeof useLanguage>
  sessionOpen: boolean
  busy: boolean
}) {
  const filename = () => getFilename(props.item.path)

  const session = () =>
    props.item.server && props.item.directory && props.item.sessionID
      ? { server: props.item.server, directory: props.item.directory, sessionID: props.item.sessionID }
      : undefined

  return (
    <button
      type="button"
      class="command-palette-row group"
      data-size="compact"
      aria-busy={props.busy || undefined}
      {...props.row}
      {...props.touch}
    >
      <Switch
        fallback={
          <div class="command-palette-row-main">
            <FileIcon node={{ path: props.item.path ?? "", type: "file" }} class="command-palette-row-icon size-4" />
            <div class="command-palette-file-path" dir="ltr">
              <span class="command-palette-file-dir">
                <SearchHighlight text={getDirectory(props.item.path ?? "")}>{wrapDirectory}</SearchHighlight>
              </span>
              <span class="command-palette-file-name">
                <SearchHighlight text={filename()}>
                  {/[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(filename()) ? wrapNumbers : undefined}
                </SearchHighlight>
              </span>
            </div>
          </div>
        }
      >
        <Match when={props.item.type === "command" || props.item.type === "setting"}>
          <div class="command-palette-row-main">
            <div class="command-palette-row-text">
              <span class="command-palette-title palette-menu-title" dir="auto">
                <SearchHighlight text={props.item.title} />
              </span>
              <Show when={props.item.description}>
                {(description) => (
                  <span class="command-palette-description" dir="auto">
                    <SearchHighlight text={description()} />
                  </span>
                )}
              </Show>
            </div>
            <Show when={props.item.setting?.projectHint}>
              {(path) => (
                <span class="command-palette-project">
                  <bdi dir="auto">{props.item.setting?.owner}</bdi> · <bdi dir="ltr">{path()}</bdi>
                </span>
              )}
            </Show>
          </div>
          <Show when={props.item.keybind}>
            <Keybind keys={formatKeybindParts(props.item.keybind ?? "", props.language.t)} variant="neutral" />
          </Show>
        </Match>
        <Match when={props.item.type === "session" && session()}>
          {(session) => (
            <PaletteSessionRow
              item={props.item}
              server={session().server}
              directory={session().directory}
              sessionID={session().sessionID}
              language={props.language}
              sessionOpen={props.sessionOpen}
              busy={props.busy}
            />
          )}
        </Match>
      </Switch>
    </button>
  )
}

function PaletteSessionRow(props: {
  item: CommandPaletteEntry
  server: ServerConnection.Key
  directory: string
  sessionID: string
  language: ReturnType<typeof useLanguage>
  sessionOpen: boolean
  busy: boolean
}) {
  const status = useSessionTabAvatarState(
    () => props.server,
    () => props.sessionID,
    () => true,
  )

  return (
    <>
      <div class="command-palette-row-main">
        <div class="relative shrink-0">
          <Show when={props.sessionOpen}>
            <span
              aria-hidden="true"
              class="pointer-events-none absolute top-1/2 h-3 w-0.5 -translate-y-1/2 rounded-[2px] bg-v2-background-bg-layer-04"
              style={{ "inset-inline-start": "-6px" }}
            />
          </Show>
          {/* A busy session shows its activity ring instead of the unread dot, as session tabs do. */}
          <SessionTabAvatarView
            project={props.item.project}
            directory={props.directory}
            unread={status.unread() && !status.loading()}
          />
        </div>
        <div class="command-palette-row-text">
          <span
            class="command-palette-title palette-menu-title"
            dir="auto"
            classList={{ "opacity-70": !!props.item.archived }}
          >
            <SearchHighlight text={props.item.title} />
          </span>
          <Show when={props.item.description}>
            {(description) => (
              <span class="command-palette-description" dir="auto" classList={{ "opacity-70": !!props.item.archived }}>
                <SearchHighlight text={description()} />
              </span>
            )}
          </Show>
        </div>
      </div>
      {/* The project avatar stays put; a working session shows its activity ring where its age would be, and a session
      being restored a loader. */}
      <Switch
        fallback={
          <Show when={props.item.updated}>
            {(updated) => (
              <Tooltip
                class="shrink-0"
                placement="top"
                value={new Intl.DateTimeFormat(props.language.intl(), {
                  day: "numeric",
                  month: "short",
                  year: "numeric",
                  hour: "numeric",
                  minute: "2-digit",
                }).format(updated())}
              >
                <span class="command-palette-meta">
                  {getRelativeTime(new Date(updated()).toISOString(), props.language.t, props.language.intl())}
                </span>
              </Tooltip>
            )}
          </Show>
        }
      >
        <Match when={props.busy}>
          <span class="command-palette-meta">
            <Loader
              class="size-3.5 shrink-0"
              role="img"
              aria-hidden="false"
              aria-label={props.language.t("common.loading")}
            />
          </span>
        </Match>
        <Match when={status.loading()}>
          <span class="command-palette-meta">
            <span class="sr-only">{props.language.t("session.timeline.working")}</span>
            <ActivityRing />
          </span>
        </Match>
      </Switch>
    </>
  )
}
