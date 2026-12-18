import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from "solid-js"
import { createStore } from "solid-js/store"
import type { HomeSessionPosition } from "@/shell/state/layout"
import type { HomeSessionGroup } from "./sessions/controller"

const HOME_SESSION_HEADER_STICKY_TOP = 12

const HOME_SESSION_HEADER_TEXT_HEIGHT = 16

const HOME_SESSION_HEADER_FADE_DISTANCE = 16

export type HomeSessionHistory = {
  restore?: HomeSessionPosition
  save: (position: HomeSessionPosition) => void
}

export function createHomeScrollController(
  groups: Accessor<HomeSessionGroup[]>,
  scrollScope: Accessor<string | undefined>,
  readFilter: Accessor<string>,
  sessionHistory?: HomeSessionHistory,
) {
  const [thumbTrack, setThumbTrack] = createSignal<HTMLDivElement>()
  const [hoverTarget, setHoverTarget] = createSignal<HTMLElement>()

  const [state, setState] = createStore<{ titleOpacity: Partial<Record<HomeSessionGroup["id"], number>> }>({
    titleOpacity: {},
  })

  const headerRefs = new Map<HomeSessionGroup["id"], HTMLDivElement>()
  const headerOffsets = new Map<HomeSessionGroup["id"], number>()
  let viewport: HTMLDivElement | undefined
  let content: HTMLDivElement | undefined
  let positionFrame: number | undefined
  let resizeObserver: ResizeObserver | undefined
  let stickyTop = HOME_SESSION_HEADER_STICKY_TOP

  // Record scroll events while the old list is still on screen. By the time the project
  // changes, a shorter list may already have clamped the viewport's scrollTop to zero.
  const positions = new Map<string, number>()
  // Reset for each edit, not for focus changes or late server results on the same query.
  const filter = createMemo(readFilter)
  const listScope = () => (filter().trim() ? undefined : scrollScope())

  createEffect(() => {
    const scope = listScope()

    if (viewport) viewport.scrollTop = scope ? (positions.get(scope) ?? 0) : 0
  })

  const rowFor = (id: string) =>
    viewport?.querySelector<HTMLButtonElement>(
      `[data-component="home-session-row-container"][data-session-id="${CSS.escape(id)}"] [data-component="home-session-row"]`,
    )

  function rememberSession(sessionID: string, keyboard = !!document.activeElement?.matches(":focus-visible")) {
    const scope = scrollScope()
    const row = rowFor(sessionID)

    if (!sessionHistory || !viewport || !scope || !row) return
    sessionHistory.save({
      scope,
      sessionID,
      offset: row.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
      keyboard,
      search: filter().trim() ? { value: filter(), inline: true } : undefined,
    })
  }

  // Anchor to the opened session, not a list index: recent activity may have reordered the rows.
  let pending = sessionHistory?.restore

  if (pending?.search && !pending.search.inline) pending = undefined

  function restoreSession() {
    if (!pending || !viewport?.isConnected) return
    const scope = scrollScope()

    if (!scope) return
    const point = pending
    pending = undefined

    if (point.scope !== scope || document.activeElement !== document.body) return

    if (point.search && filter() !== point.search.value) return
    const row = rowFor(point.sessionID)

    if (!row) {
      // An older match may only be available from the server's search response.
      if (point.search) pending = point

      return
    }

    viewport.scrollTop += row.getBoundingClientRect().top - viewport.getBoundingClientRect().top - point.offset
    row.dataset.suppressLinkTooltip = ""
    row.focus({ preventScroll: true, focusVisible: point.keyboard })
    delete row.dataset.suppressLinkTooltip
    row.scrollIntoView({ block: "nearest", inline: "nearest" })
  }

  createEffect(() => {
    const items = groups()
    const ids = new Set(items.map((group) => group.id))
    headerRefs.forEach((_, id) => {
      if (!ids.has(id)) headerRefs.delete(id)
    })
    headerOffsets.forEach((_, id) => {
      if (!ids.has(id)) headerOffsets.delete(id)
    })

    if (items.length === 0) {
      content = undefined
      bindResizeObserver()
    }

    queuePositionUpdate()
  })

  onCleanup(() => {
    if (positionFrame !== undefined) cancelAnimationFrame(positionFrame)
    resizeObserver?.disconnect()
  })

  function queuePositionUpdate() {
    if (typeof requestAnimationFrame === "undefined") {
      updatePositionCache()

      return
    }

    if (positionFrame !== undefined) return
    positionFrame = requestAnimationFrame(() => {
      positionFrame = undefined
      updatePositionCache()
    })
  }

  function updatePositionCache() {
    if (!viewport) return
    restoreSession()

    const header = groups()
      .map((group) => headerRefs.get(group.id))
      .find((element) => element !== undefined)

    if (header) {
      const top = Number.parseFloat(getComputedStyle(header).top)

      if (Number.isFinite(top)) stickyTop = top
    }

    // offsetTop counts from the headers' positioned list, below the sticky search; scrollTop counts from the top of
    // the scroll content. The list never sticks, so measure it once to put both in the scroll content's frame.
    const parent = header?.offsetParent

    const listTop =
      parent instanceof HTMLElement
        ? parent.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop
        : 0

    // A stuck header's offsetTop includes its sticky shift, so it depends on the scroll position at measurement time.
    // The group's rows right after it never stick: their top minus the header's height is the header's resting place.
    groups().forEach((group) => {
      const element = headerRefs.get(group.id)

      if (!element) return
      const rows = element.nextElementSibling
      const top = rows instanceof HTMLElement ? rows.offsetTop - element.offsetHeight : element.offsetTop
      headerOffsets.set(group.id, listTop + top)
    })
    update(viewport.scrollTop)
  }

  function update(scrollTop: number) {
    const items = groups()
    items.forEach((group, index) => {
      const nextOffset = items
        .slice(index + 1)
        .map((item) => headerOffsets.get(item.id))
        .find((offset) => offset !== undefined)

      const fadeEnd = stickyTop + HOME_SESSION_HEADER_TEXT_HEIGHT
      const nextTop = nextOffset === undefined ? undefined : nextOffset - scrollTop

      const opacity =
        nextTop === undefined ? 1 : Math.max(0, Math.min(1, (nextTop - fadeEnd) / HOME_SESSION_HEADER_FADE_DISTANCE))

      setState("titleOpacity", group.id, Math.round(opacity * 1000) / 1000)
    })
  }

  function bindResizeObserver() {
    resizeObserver?.disconnect()

    if (typeof ResizeObserver === "undefined") return
    resizeObserver = new ResizeObserver(queuePositionUpdate)

    if (viewport) resizeObserver.observe(viewport)

    if (content) resizeObserver.observe(content)
  }

  function containWheel(event: WheelEvent) {
    if (!viewport) return

    if (event.defaultPrevented || event.ctrlKey || !event.deltaY) return

    if (!(event.target instanceof Element)) return
    const scrollable = event.target.closest<HTMLElement>("[data-scrollable]")

    if (
      scrollable !== viewport &&
      scrollable &&
      (event.deltaY < 0
        ? scrollable.scrollTop > 0
        : scrollable.scrollTop < scrollable.scrollHeight - scrollable.clientHeight)
    )
      return
    event.preventDefault()
  }

  return {
    viewport: {
      rememberSession,
      thumbTrack,
      hoverTarget,
      setThumbTrack,
      setHoverTarget,
      setViewport: (element: HTMLDivElement) => {
        viewport = element
        bindResizeObserver()
        queuePositionUpdate()
      },
      update(scrollTop: number) {
        const scope = listScope()

        if (scope) positions.set(scope, scrollTop)
        update(scrollTop)
      },
      containWheel,
    },
    header: {
      setContent: (element: HTMLDivElement) => {
        content = element
        bindResizeObserver()
        queuePositionUpdate()
      },
      setHeader: (id: HomeSessionGroup["id"], element: HTMLDivElement) => {
        // Header elements are reused by position, so one can move to another group when the groups change.
        headerRefs.forEach((registered, key) => {
          if (registered === element && key !== id) headerRefs.delete(key)
        })
        headerRefs.set(id, element)
        queuePositionUpdate()
      },
      titleOpacity: (id: HomeSessionGroup["id"]) => state.titleOpacity[id] ?? 1,
    },
  }
}

export type HomeScrollController = ReturnType<typeof createHomeScrollController>
