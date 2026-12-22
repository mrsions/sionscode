import { useCommand } from "@/shell/commands/command"
import { useLanguage } from "@/runtime/i18n/language"
import { useServers } from "@/runtime/server/registry"
import { displayName } from "@opencode/ui/project-avatar"
import { sessionLabel } from "@/session/title"
import { makeEventListener } from "@solid-primitives/event-listener"
import { useQuery } from "@tanstack/solid-query"
import { useSettings } from "@/settings/model"
import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import type { HomeSessionHistory } from "../scroll"
import type { HomeController } from "../model"
import { groupSessions, homeSessionSearchKey, type HomeSessionRecord, type HomeSessionsController } from "./controller"
import { homeSessionSearchQuery } from "./queries"
import {
  INITIAL_HOME_SESSION_SEARCH_STATE,
  selectSearchExact,
  selectSearchFailed,
  selectSearchHighlighted,
  selectSearchLookingUp,
  selectSearchOpen,
  selectSearchQuery,
  selectSearchRemote,
  selectSearchRemotePending,
  selectSearchValue,
  transitionHomeSessionSearch,
  type HomeSessionSearchEffect,
  type HomeSessionSearchEvent,
} from "./search-machine"

type HomeSessionSearchSource = Pick<HomeSessionsController, "data" | "session">

type PanelPosition = { key: string; offset: number; query: string; scope: string }

type PendingLookup = { controller: AbortController; timer: ReturnType<typeof setTimeout> }

/** `inline` filters Home's list in place instead of opening a results panel. */
export function createHomeSessionSearchController(
  home: HomeController,
  sessions: HomeSessionSearchSource,
  inline: () => boolean = () => false,
  history?: HomeSessionHistory,
) {
  const command = useCommand()
  const language = useLanguage()
  const servers = useServers()
  const settings = useSettings()

  const [searchState, setSearchState] = createSignal(INITIAL_HOME_SESSION_SEARCH_STATE)
  const [position, setPosition] = createSignal<PanelPosition>()
  let lookup: PendingLookup | undefined
  let remoteTimer: ReturnType<typeof setTimeout> | undefined
  let root: HTMLDivElement | undefined
  let input: HTMLInputElement | undefined
  let list: HTMLDivElement | undefined
  const query = createMemo(() => selectSearchQuery(searchState()))
  const highlighted = createMemo(() => selectSearchHighlighted(searchState()))

  const dispatch = (event: HomeSessionSearchEvent) =>
    untrack(() => {
      const previous = searchState()
      const next = transitionHomeSessionSearch(previous, event)

      if (next.state !== previous) setSearchState(next.state)
      next.effects.forEach(run)
    })

  function run(effect: HomeSessionSearchEffect) {
    if (effect.type === "remote.schedule" || effect.type === "remote.cancel") {
      clearTimeout(remoteTimer)

      if (effect.type === "remote.cancel") return
      const query = effect.query
      remoteTimer = setTimeout(() => dispatch({ type: "remote.due", query }), effect.delayMs)

      return
    }

    clearTimeout(lookup?.timer)
    lookup?.controller.abort()
    lookup = undefined

    if (effect.type === "lookup.abort") return
    const controller = new AbortController()
    const attempt = effect.attempt
    const timer = setTimeout(() => dispatch({ type: "lookup.timed-out", attempt }), effect.timeoutMs)
    lookup = { controller, timer }
    void sessions.session.lookup(effect.sessionID, controller.signal).then(
      (record) => {
        clearTimeout(timer)
        dispatch({ type: "lookup.resolved", attempt, record })
      },
      () => {
        clearTimeout(timer)

        if (controller.signal.aborted) return
        dispatch({ type: "lookup.failed", attempt })
      },
    )
  }

  const archived = createMemo(() => settings.general.newNavigation() && settings.navigation.get().archived)

  // Focus and highlight changes must not reset the query while clicking a result or retrying.
  const remoteText = createMemo(() => selectSearchRemote(searchState()))

  const remote = useQuery(() =>
    homeSessionSearchQuery(home.server.focused(), home.server.focusedContext(), {
      search: remoteText(),
      directories: sessions.data.searchDirectories(),
      archived: archived(),
    }),
  )

  const remotePending = () => selectSearchRemotePending(searchState()) || remote.isFetching

  const results = createMemo(() => {
    const value = query().toLowerCase()

    if (!value) return []

    const records = sessions.data
      // Reading unresolved query data can suspend Home and detach a pressed button before its click.
      .searchRecords(remote.isSuccess ? (remote.data?.() ?? []) : [], archived())
      .filter((record) => `${sessionLabel(record.session)} ${record.projectName}`.toLowerCase().includes(value))

    const exact = selectSearchExact(searchState())

    if (!exact || records.some((record) => record.session.id === exact.session.id)) return records

    return [exact, ...records]
  })

  const status = createMemo(() => {
    if (sessions.data.loading() || selectSearchLookingUp(searchState())) return "loading"

    if (results().length) return "ready"

    if (remotePending()) return "loading"

    if (selectSearchFailed(searchState()) || remote.isError) return "failed"

    return "ready"
  })

  function retry() {
    focus()

    if (status() !== "failed") return

    if (selectSearchFailed(searchState())) return dispatch({ type: "lookup.retry" })

    void remote.refetch()
  }

  const active = createMemo(() => {
    const records = results()

    if (records.some((record) => homeSessionSearchKey(record) === highlighted())) return highlighted()

    return records[0] ? homeSessionSearchKey(records[0]) : ""
  })

  const open = createMemo(() => !inline() && selectSearchOpen(searchState()))

  const groups = createMemo(() => (inline() && query() ? groupSessions(results(), language) : sessions.data.groups()))

  const placeholder = createMemo(() => {
    const project = home.project.selected()

    if (project) return language.t("home.sessions.search.placeholder.scoped", { scope: displayName(project) })

    if (home.server.list().length > 1) {
      const conn = home.server.focused()

      if (conn) return language.t("home.sessions.search.placeholder.scoped", { scope: servers.label(conn) })
    }

    return language.t("home.sessions.search.placeholder")
  })

  const scope = createMemo(() => {
    const selection = home.selection.value()

    return `${selection.server ?? ""}\0${selection.directory ?? ""}`
  })

  // An exact match belongs to the server and project it was looked up in.
  createEffect(() => {
    const connected = home.server.focusedContext()?.sdk.connection.status() === "connected"
    dispatch({ type: "scope.changed", scope: scope(), connected })
  })

  onCleanup(
    makeEventListener(document, "pointerdown", (event) => {
      if (!open()) return
      const target = event.target

      if (!(target instanceof Node) || root?.contains(target)) return
      close()
    }),
  )
  onCleanup(() => dispatch({ type: "disposed" }))

  // Home's Find focuses its session search, so Settings > Shortcuts lists one Find and one Search sessions.
  command.register("home.search", () => [
    {
      id: "session.search",
      title: language.t("session.search.placeholder"),
      keybind: "mod+f",
      hidden: true,
      onSelect: focus,
    },
  ])

  function focus() {
    input?.focus()
    dispatch({ type: "focused" })
  }

  // Focus moving inside the search (to a result) keeps it open; the window losing focus keeps the input focused.
  function blur(next: EventTarget | null) {
    if ((next instanceof Node && root?.contains(next)) || document.activeElement === input) return

    // Leaving the search unmounts its panel. Keep a selected row anchored, or remember
    // the raw scroll position if the user only scrolled without choosing a result.
    if (!position() && open() && list?.isConnected) {
      const key = highlighted()
      const row = key && optionFor(key)
      const offset = row ? row.getBoundingClientRect().top - list.getBoundingClientRect().top : list.scrollTop
      setPosition({ key, offset, query: query(), scope: scope() })
    }

    dispatch({ type: "blurred" })
  }

  function close() {
    dispatch({ type: "closed" })
  }

  const optionFor = (key: string) => list?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)

  // Both Tab and Back reopen the panel. Wait for the selected match, which can arrive
  // with the server results, and stop restoring as soon as the user changes selection.
  createEffect(() => {
    const point = position()

    if (!point) return

    if (query() !== point.query || scope() !== point.scope || highlighted() !== point.key || inline()) {
      setPosition(undefined)

      return
    }

    if (!open() || status() !== "ready" || !active() || (point.key && active() !== point.key)) return

    const frame = requestAnimationFrame(() => {
      const viewport = list
      const row = point.key && optionFor(point.key)

      if (!viewport || document.activeElement !== input || (point.key && !row)) return
      setPosition(undefined)
      // The scroll can move a link under the pointer, obscuring the restored result with its URL.
      viewport.dataset.suppressLinkTooltip = ""

      if (row) {
        viewport.scrollTop += row.getBoundingClientRect().top - viewport.getBoundingClientRect().top - point.offset
        row.scrollIntoView({ block: "nearest" })
      } else viewport.scrollTop = point.offset

      requestAnimationFrame(() => delete viewport.dataset.suppressLinkTooltip)
    })

    onCleanup(() => cancelAnimationFrame(frame))
  })

  function restore(autofocus: boolean) {
    const point = history?.restore
    const search = point?.search

    if (!point || !search || point.scope !== scope() || search.inline !== inline()) return false
    dispatch({ type: "input.changed", value: search.value })

    if (inline()) return true

    if (autofocus) focus()

    if (search.option) {
      dispatch({ type: "highlight.changed", key: search.option })
      setPosition({ key: search.option, offset: point.offset, query: query(), scope: point.scope })
    }

    return true
  }

  function select(record: HomeSessionRecord, options?: { background?: boolean }) {
    if (!options?.background && history) {
      const option = inline() ? undefined : homeSessionSearchKey(record)
      const row = option && optionFor(option)
      history.save({
        scope: scope(),
        sessionID: record.session.id,
        offset: row && list ? row.getBoundingClientRect().top - list.getBoundingClientRect().top : 0,
        keyboard: true,
        search: { value: selectSearchValue(searchState()), inline: inline(), option },
      })
    }

    sessions.session.open(record.session, options)

    if (!options?.background) close()
  }

  return {
    query: {
      scope,
      restore,
      value: () => selectSearchValue(searchState()),
      placeholder,
      open,
      focus,
      blur,
      input: (value: string) => {
        if (value === selectSearchValue(searchState())) return
        dispatch({ type: "input.changed", value })

        // Editing resets the active option to the first match, even if the panel stays mounted.
        if (list?.isConnected) list.scrollTop = 0
      },
      close,
    },
    result: {
      status,
      retry,
      list: results,
      groups,
      active,
      highlight: (record: HomeSessionRecord) =>
        dispatch({ type: "highlight.changed", key: homeSessionSearchKey(record) }),
      move: (delta: number) => {
        const records = results()

        if (records.length === 0) return
        const index = records.findIndex((record) => homeSessionSearchKey(record) === active())
        const next = ((index === -1 ? 0 : index) + delta + records.length) % records.length
        dispatch({ type: "highlight.changed", key: homeSessionSearchKey(records[next]) })
        optionFor(highlighted())?.scrollIntoView({ block: "nearest" })
      },
      select,
      selectActive: () => {
        const record = results().find((item) => homeSessionSearchKey(item) === active())

        if (record) select(record)
      },
    },
    element: {
      setRoot: (element: HTMLDivElement) => (root = element),
      setInput: (element: HTMLInputElement) => (input = element),
      setList: (element: HTMLDivElement) => {
        // Chromium makes an overflowing viewport a Tab stop. The input owns keyboard
        // navigation through its active descendant, so Shift+Tab should leave the search.
        element.tabIndex = -1
        list = element
      },
    },
  }
}

export type HomeSessionSearchController = ReturnType<typeof createHomeSessionSearchController>
