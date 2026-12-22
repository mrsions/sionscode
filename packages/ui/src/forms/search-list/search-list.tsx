import {
  createContext,
  createEffect,
  createMemo,
  createSelector,
  For,
  type JSX,
  on,
  onCleanup,
  onMount,
  Show,
  useContext,
} from "solid-js"
import { makeEventListener } from "@solid-primitives/event-listener"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import { Icon } from "@opencode/ui/icon"
import { MenuScroll } from "../../components/menu-scroll"
import { TextInput } from "../text-input/text-input"
import { createTypeahead } from "../typeahead/controller"
import { searchListMove, searchListTarget } from "./navigation"
import "./search-list.css"

/** Attributes for a row's element: spread them, then override a handler to change what the pointer does. */
export type SearchListRow = {
  id: string
  role: "option"
  "aria-selected": boolean
  "data-slot": "search-list-row"
  "data-active": "" | undefined
  onMouseMove: (event: MouseEvent) => void
  onMouseDown: (event: MouseEvent) => void
  onClick: () => void
}

/** Attributes for the input of a field passed as `field`: spread them onto it. */
export type SearchListField = {
  role: "combobox"
  "aria-expanded": boolean
  "aria-autocomplete": "list"
  "aria-controls": string | undefined
  "aria-activedescendant": string | undefined
  onInput: (event: InputEvent & { currentTarget: HTMLInputElement }) => void
  onKeyDown: (event: KeyboardEvent) => void
}

export type SearchListHandle<T> = {
  /** Return focus to the built-in field after an action in the list. */
  focus: () => void
  active: () => T | undefined
  /** `pointer` marks a highlight the pointer took through a row handler of the page's own, as the row's own does. */
  setActive: (key: string | undefined, input?: "pointer") => void
}

const QueryContext = createContext<() => string>(() => "")

/**
 * A search field over sectioned results. Rows that share a `section` key list together under one header, which sticks
 * while its rows scroll beneath it until the next header pushes it away. The first row is active until the user picks
 * another: ↑/↓ wrap, ⌘ or ⌥ with ↑/↓ jump between sections, Home/End go to the ends, Enter selects and Escape closes.
 * A page can keep its own field through `field` and float the results beneath it with `popover`.
 */
export function SearchList<T>(props: {
  query: string
  onQuery: (query: string) => void
  /** Keep the keyboard choice in place as results arrive or part of the query is deleted. */
  anchorKeyboardSelection?: boolean
  /** Enter first reveals an offscreen choice. Require a fresh key press to activate it. */
  revealBeforeSelect?: boolean
  placeholder: string
  /** Full accessible name when the built-in field uses a shorter placeholder. */
  inputLabel?: string
  /** The results' accessible name; the placeholder by default. */
  label?: string
  /** Show a clear button while the built-in field has text. */
  clearable?: boolean
  /** Controls after the field, such as icon buttons. */
  trailing?: JSX.Element
  /** A search field of the page's own in place of the built-in one. */
  field?: (field: SearchListField) => JSX.Element
  /** Whether the results show. Closed, only the field remains and the list leaves keys to the page. On by default. */
  open?: boolean
  /** Float the results beneath the field on a raised surface, over what follows it. */
  popover?: boolean
  items: T[]
  key: (item: T) => string
  section?: (item: T) => string
  /** Rows that show the same thing in two sections. ↑/↓ step past a copy, so the highlight always lands somewhere new. */
  same?: (a: T, b: T) => boolean
  /** A section's header, from its first row. */
  header?: (item: T) => JSX.Element
  /** Shown in place of the rows when there are none. */
  empty: JSX.Element
  /** A note beneath the rows, such as a hint that more results are hidden. */
  footer?: JSX.Element
  /** Whether to draw the top edge fade beneath sticky headers. On by default. */
  topFade?: boolean
  /** Where the results start scrolled each time they mount, such as a position kept from an earlier visit. */
  scrollTop?: number
  onScroll?: (scrollTop: number) => void
  onSelect: (item: T) => void
  onActive?: (item: T | undefined) => void
  /** Runs before the list's own keys; call `preventDefault` to claim one. */
  onKeyDown?: (event: KeyboardEvent, active: T | undefined) => void
  onClose?: () => void
  ref?: (handle: SearchListHandle<T>) => void
  class?: string
  /** A row. `item` stays current while results with the same key replace it, so the row keeps its element. */
  children: (item: () => T, row: SearchListRow) => JSX.Element
}) {
  let searchInput: HTMLInputElement | undefined
  let viewport: HTMLDivElement | undefined
  let results: HTMLDivElement | undefined
  let fade: HTMLDivElement | undefined

  const sectionOf = (item: T) => props.section?.(item) ?? ""
  const open = () => props.open ?? true
  const topFade = () => props.topFade ?? true

  // Sections in the order their first row arrives; rows then list section by section, which is also the arrow order.
  const groups = createMemo(() => {
    const all = new Map<string, T[]>()

    props.items.forEach((item) => {
      const list = all.get(sectionOf(item))

      if (list) list.push(item)
      else all.set(sectionOf(item), [item])
    })

    return all
  })

  const rows = createMemo(() => [...groups().values()].flat())
  const byKey = createMemo(() => new Map(rows().map((item) => [props.key(item), item] as const)))
  const sectionKeys = createMemo<string[]>((previous) => stable(previous, [...groups().keys()]))

  const typeahead = createTypeahead<T>({
    items: rows,
    key: (item) => props.key(item),
    onSelect: (item) => props.onSelect(item),
    onClose: props.onClose && (() => props.onClose?.()),
  })

  const activeKey = createMemo(() => {
    const item = typeahead.activeItem()

    return item === undefined ? undefined : props.key(item)
  })

  // Moving the highlight updates the two rows it leaves and lands on, not every row.
  const isActive = createSelector(activeKey)

  // The first row shows from the top, so its header is never hidden; any other row scrolls in only as far as needed.
  const reveal = () => {
    const item = typeahead.activeItem()

    if (!viewport) return

    if (item === undefined || item === rows()[0]) return viewport.scrollTo({ top: 0 })
    document.getElementById(typeahead.optionID(item))?.scrollIntoView({ block: "nearest" })
  }

  // Rows fade out where they run under the top header or past the bottom edge. Each fade reaches full strength once
  // 15 px is hidden, so it eases in with the scroll. The top fade follows the header over the topmost section and
  // measures what that section has hidden, so a header that pushes the last one away starts clear again. Sections and
  // scroll extent are measured when the list lays out, so scrolling only does arithmetic.
  let sections: { top: number; bottom: number; header: number }[] = []
  let maxScroll = 0
  const lastFade = { offset: "", top: "", bottom: "" }

  const edges = (scroll: number) => {
    if (!viewport) return
    const strength = (hidden: number) => String(Math.min(1, Math.max(0, hidden / 15)))

    if (topFade() && fade) {
      const current = sections.findLast((section) => section.top - scroll < section.header)

      // A stuck header sits at the top until its section's end pushes it up.
      const offset = current?.header
        ? Math.min(Math.max(current.top - scroll, 0) + current.header, current.bottom - scroll)
        : 0

      const nextOffset = `${Math.max(0, offset)}px`
      const nextTop = strength(current ? scroll - current.top : 0)

      if (lastFade.offset !== nextOffset) {
        lastFade.offset = nextOffset
        fade.style.setProperty("--search-list-fade-offset", nextOffset)
      }

      if (lastFade.top !== nextTop) {
        lastFade.top = nextTop
        fade.style.setProperty("--search-list-fade-top", nextTop)
      }
    }

    const nextBottom = strength(maxScroll - scroll)

    if (lastFade.bottom !== nextBottom) {
      lastFade.bottom = nextBottom
      viewport.style.setProperty("--search-list-fade-bottom", nextBottom)
    }
  }

  let pointed: string | undefined
  let height = 0

  // Reveal a choice clipped by a shorter list, but don't undo a pointer highlight or
  // a manual scroll that had already put the row outside the previous viewport.
  const keepVisible = (previous?: number) => {
    const item = typeahead.activeItem()

    if (!viewport || item === undefined || item === rows()[0] || activeKey() === pointed) return
    const row = document.getElementById(typeahead.optionID(item))

    if (!row) return
    const rect = row.getBoundingClientRect()
    const top = viewport.getBoundingClientRect().top
    const bottom = rect.bottom - top

    if (previous !== undefined && bottom > previous) return

    if (bottom + parseFloat(getComputedStyle(row).scrollMarginBottom) > viewport.clientHeight) reveal()
  }

  const measure = () => {
    if (!viewport) return
    const previous = height
    height = viewport.clientHeight

    const content = viewport.scrollHeight

    if (height && height < previous) {
      // When the keyboard opens, keep the last result in view only if the reader
      // reached the end of this same list. A keyboard choice takes precedence.
      const atEnd = maxScroll > 0 && Math.abs(viewport.scrollTop - maxScroll) < 1

      if (props.anchorKeyboardSelection && !anchor && atEnd && content === previous + maxScroll) {
        viewport.scrollTop = content - height
      } else {
        keepVisible(previous)
      }
    }

    const scroll = viewport.scrollTop
    maxScroll = Math.max(0, content - height)

    if (topFade()) {
      const origin = viewport.getBoundingClientRect().top - scroll

      sections = [...viewport.querySelectorAll<HTMLElement>('[data-slot="search-list-section"]')].map((section) => {
        const rect = section.getBoundingClientRect()

        // A sticky header stays inside its section's content box, so the section's bottom padding is out of its reach.
        return {
          top: rect.top - origin,
          bottom: rect.bottom - origin - parseFloat(getComputedStyle(section).paddingBottom),
          header: section.querySelector<HTMLElement>('[data-slot="search-list-header"]')?.offsetHeight ?? 0,
        }
      })
    }

    edges(scroll)
  }

  createResizeObserver(() => [viewport, results], measure)
  createEffect(
    on(
      rows,
      () => {
        if (topFade()) measure()
      },
      { defer: true },
    ),
  )

  createEffect(() => props.onActive?.(typeahead.activeItem()))

  // Remember the keyboard row's position inside the viewport. Delayed results can
  // insert a whole section above a choice without changing its key or the query.
  let anchor: { row: HTMLElement; top: number; scroll: number; height: number } | undefined

  const remember = () => {
    const id = typeahead.activeID()
    const row = id && document.getElementById(id)

    if (!viewport || !row) return
    const top = row.getBoundingClientRect().top - viewport.getBoundingClientRect().top
    anchor = { row, top, scroll: viewport.scrollTop, height: viewport.clientHeight }
  }

  // The height that held a choice in place only applies to the original window size.
  const releaseHeight = () => {
    if (viewport) viewport.style.maxHeight = ""
  }

  const restore = (source: "resize" | "query" | "results") => {
    if (!viewport || !anchor || !anchor.row.isConnected || anchor.row.id !== typeahead.activeID()) {
      anchor = undefined

      return reveal()
    }

    const rect = anchor.row.getBoundingClientRect()
    const shift = rect.top - viewport.getBoundingClientRect().top - anchor.top
    const growth = viewport.clientHeight - anchor.height

    // Growing by less than a row clips the preceding section header and leaves
    // too little scroll range to hold the choice. Keep this query's old height.
    if (
      source === "results" &&
      shift > 0 &&
      growth > 0 &&
      growth < rect.height &&
      viewport.scrollHeight > viewport.clientHeight
    ) {
      viewport.style.maxHeight = `${anchor.height}px`
    }

    viewport.scrollTop += shift
    reveal()
    remember()
  }

  createEffect(() => {
    if (!props.anchorKeyboardSelection) return
    makeEventListener(window, "resize", () => {
      releaseHeight()

      // Wrapping paths can push the choice out of view without changing the list height.
      if (anchor) restore("resize")
    })
  })

  // A fresh query reveals its active row. Results that arrive later for the same query bring a chosen row back into view,
  // but leave the list where the wheel put it while the first row is still the default or the pointer took the row.
  let revealed = props.query

  createEffect(
    on(
      rows,
      (all) => {
        const fresh = props.query !== revealed
        revealed = props.query

        if (fresh && props.anchorKeyboardSelection) releaseHeight()

        if (!fresh && (typeahead.activeItem() === all[0] || activeKey() === pointed)) return

        if (!fresh && props.anchorKeyboardSelection && !anchor) return
        const frame = requestAnimationFrame(() => restore(fresh ? "query" : "results"))
        onCleanup(() => cancelAnimationFrame(frame))
      },
      { defer: true },
    ),
  )

  const choose = (key: string | undefined, input?: "pointer") => {
    anchor = undefined
    pointed = input === "pointer" ? key : undefined
    typeahead.setActive(key)
  }

  props.ref?.({
    focus: () => searchInput?.focus({ preventScroll: true }),
    active: typeahead.activeItem,
    setActive: choose,
  })

  // A reader can scroll the active row behind a sticky header without moving the selection.
  const revealHidden = () => {
    const id = typeahead.activeID()
    const row = id && document.getElementById(id)

    if (!viewport || !row) return false
    const bounds = viewport.getBoundingClientRect()
    const rect = row.getBoundingClientRect()
    const header = row.closest('[data-slot="search-list-section"]')?.querySelector('[data-slot="search-list-header"]')
    const top = Math.max(bounds.top, header?.getBoundingClientRect().bottom ?? bounds.top)

    // Show the end of a wrapped path even when the whole row cannot fit above the keyboard.
    const visible = rect.bottom - Math.max(rect.top, top)

    if (rect.bottom <= bounds.bottom + 1 && visible > 0 && visible >= Math.min(rect.height, bounds.bottom - top) / 2) {
      return false
    }

    choose(activeKey())
    row.scrollIntoView({ block: "end" })

    if (props.anchorKeyboardSelection) remember()

    return true
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing) return
    props.onKeyDown?.(event, typeahead.activeItem())

    if (event.defaultPrevented || !open()) return

    if (event.key === "Enter" && props.revealBeforeSelect && (event.repeat || revealHidden())) {
      event.preventDefault()
      event.stopPropagation()

      return
    }

    const move = searchListMove(event)

    if (!move) return typeahead.onKeyDown(event)
    event.preventDefault()
    event.stopPropagation()
    const all = rows()
    const sections = all.map(sectionOf)
    const active = typeahead.activeItem()
    const from = active === undefined ? -1 : all.indexOf(active)

    const step = (index: number): number => {
      const next = searchListTarget(sections, index, move)
      const copy = (move === "next" || move === "previous") && active !== undefined && next !== from

      return copy && props.same?.(all[next]!, active) ? step(next) : next
    }

    const target = all[step(from)]

    if (target === undefined) return
    choose(props.key(target))
    reveal()

    if (props.anchorKeyboardSelection) remember()
  }

  onMount(() => {
    const top = props.scrollTop

    if (top === undefined) return

    // A parent can switch to a height-limited popover on mount. Restore after that layout change.
    queueMicrotask(() => {
      if (!viewport?.isConnected) return
      viewport.scrollTop = top
      keepVisible()
    })
  })

  const field: SearchListField = {
    role: "combobox",
    get "aria-expanded"() {
      return open()
    },
    "aria-autocomplete": "list",
    get "aria-controls"() {
      return open() ? typeahead.listID : undefined
    },
    get "aria-activedescendant"() {
      return open() ? typeahead.activeID() : undefined
    },
    onInput: (event) => {
      const query = event.currentTarget.value
      const deleting = !event.isComposing && event.inputType?.startsWith("delete")

      if (!props.anchorKeyboardSelection || !deleting || !query.trim() || pointed !== undefined) choose(undefined)
      props.onQuery(query)
    },
    onKeyDown,
  }

  const row = (key: string, item: () => T): SearchListRow => ({
    get id() {
      return typeahead.optionID(item())
    },
    role: "option",
    get "aria-selected"() {
      return isActive(key)
    },
    "data-slot": "search-list-row",
    get "data-active"() {
      return isActive(key) ? ("" as const) : undefined
    },
    onMouseMove: (event) => {
      // A static cursor must not take the active row while the keyboard scrolls rows beneath it.
      if (event.movementX === 0 && event.movementY === 0) return
      choose(key, "pointer")
    },
    // Focus stays in the field.
    onMouseDown: (event) => event.preventDefault(),
    onClick: () => props.onSelect(item()),
  })

  // Every highlighted row reads this, so the query is trimmed and lower-cased once per keystroke, not once per row.
  const needle = createMemo(() => props.query.trim().toLowerCase())

  return (
    <QueryContext.Provider value={needle}>
      <div data-component="search-list" data-popover={props.popover ? "" : undefined} class={props.class}>
        <Show
          when={props.field}
          fallback={
            <div data-slot="search-list-search">
              <TextInput
                {...field}
                ref={searchInput}
                value={props.query}
                showClearButton={props.clearable && !!props.query}
                onClearClick={() => {
                  searchInput?.focus({ preventScroll: true })
                  choose(undefined)
                  props.onQuery("")
                }}
                autofocus
                autocomplete="off"
                autocorrect="off"
                autocapitalize="off"
                spellcheck={false}
                appearance="large"
                placeholder={props.placeholder}
                aria-label={props.inputLabel ?? props.placeholder}
                leadingIcon={<Icon name="magnifying-glass" />}
                trailing={props.trailing}
              />
            </div>
          }
        >
          {(custom) => custom()(field)}
        </Show>
        <div data-slot="search-list-body" hidden={!open()}>
          <MenuScroll
            data-slot="search-list-scroll"
            viewportRef={(element) => (viewport = element)}
            onScroll={(event) => {
              const top = event.currentTarget.scrollTop

              // A manual scroll hands control back to the reader until the next key.
              if (anchor && top !== anchor.scroll) anchor = undefined
              // Callers read clean layout before edge-fade properties mutate the viewport.
              props.onScroll?.(top)
              edges(top)
            }}
          >
            <Show when={topFade()}>
              <div ref={fade} data-slot="search-list-fade" aria-hidden="true" />
            </Show>
            <div
              ref={results}
              id={typeahead.listID}
              data-slot="search-list-results"
              role="listbox"
              hidden={rows().length === 0}
              aria-label={props.label ?? props.placeholder}
            >
              <For each={sectionKeys()}>
                {(section) => {
                  const keys = createMemo<string[]>((previous) =>
                    stable(previous, (groups().get(section) ?? []).map(props.key)),
                  )

                  const first = () => byKey().get(keys()[0] ?? "")

                  const header = createMemo(() =>
                    props.header && first() !== undefined ? props.header(first()!) : undefined,
                  )

                  const id = `${typeahead.listID}-section-${encodeURIComponent(section)}`

                  return (
                    <div data-slot="search-list-section" role="group" aria-labelledby={header() ? id : undefined}>
                      <Show when={header()}>
                        {(content) => (
                          <div id={id} data-slot="search-list-header">
                            {content()}
                          </div>
                        )}
                      </Show>
                      <For each={keys()}>
                        {(key) => {
                          // A row that is leaving keeps its last item until it is removed.
                          const item = createMemo<T>((previous) => byKey().get(key) ?? previous, byKey().get(key)!)

                          return props.children(item, row(key, item))
                        }}
                      </For>
                    </div>
                  )
                }}
              </For>
            </div>
            <Show when={rows().length === 0}>
              <div data-slot="search-list-empty">{props.empty}</div>
            </Show>
          </MenuScroll>
          <Show when={props.footer}>
            <div data-slot="search-list-footer">{props.footer}</div>
          </Show>
        </div>
      </div>
    </QueryContext.Provider>
  )
}

/** Text with its first match for the list's query marked. One mark per row keeps short queries from speckling the list. */
export function SearchHighlight(props: { text: string; children?: (text: string) => JSX.Element }) {
  const render = (text: string) => (props.children ? props.children(text) : text)
  const needle = useContext(QueryContext)
  const haystack = createMemo(() => props.text.toLowerCase())

  const match = createMemo(() => {
    const at = needle() ? haystack().indexOf(needle()) : -1

    // Lower-casing a few scripts changes the length, and then offsets no longer line up with the text.
    if (at === -1 || haystack().length !== props.text.length) return

    return { at, end: at + needle().length }
  })

  return (
    <Show when={match()} fallback={render(props.text)}>
      {(range) => (
        <>
          {render(props.text.slice(0, range().at))}
          <mark data-slot="search-list-match">{render(props.text.slice(range().at, range().end))}</mark>
          {render(props.text.slice(range().end))}
        </>
      )}
    </Show>
  )
}

function stable(previous: string[] | undefined, next: string[]) {
  return previous && previous.length === next.length && previous.every((value, index) => value === next[index])
    ? previous
    : next
}
