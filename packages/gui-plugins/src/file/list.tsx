import { createFileTreeIconResolver, getBuiltInSpriteSheet } from "@pierre/trees"
import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { createVirtualizer, defaultRangeExtractor } from "@tanstack/solid-virtual"
import { getDirectory, getFilename } from "@opencode/util/path"
import type { ChangeKind } from "@opencode/plugin/gui/review"
import { createKeyed, type MountedSession, type SessionScreen } from "@opencode/plugin/gui"
import { OpenInAppContextMenuV2, useOpenInApp } from "./open-in-app"
import { distinguishingFolders, resolveOpenInAppPath } from "./path"
import { FILE_TREE_ROW_HEIGHT, kindChange, normalizeFileTreeV2Path } from "./tree-model"

const kindLabel = (kind: ChangeKind) => {
  if (kind === "add") return "A"

  if (kind === "del") return "D"

  return "M"
}

function virtualScrollElement(root: HTMLElement | undefined) {
  return root?.isConnected ? root.closest<HTMLDivElement>("[data-scrollable]") : null
}

// A manual scroll leaves the keyboard choice in place. Check the filename as well as the row:
// a long directory can push the entire name past the inline edge of the pane.
export function ensureFileOptionVisible(id: string) {
  const row = document.getElementById(id)
  const viewport = row?.closest<HTMLElement>("[data-scrollable]")
  const name = row?.querySelector('[data-slot="file-tree-v2-filename"]')
  const end = row?.querySelector('[data-slot="file-tree-v2-end"], [data-slot="file-tree-v2-change"]')

  if (!row || !viewport || !name || !end) return false
  const bounds = viewport.getBoundingClientRect()
  const top = bounds.top + viewport.clientTop
  const left = bounds.left + viewport.clientLeft
  const rect = row.getBoundingClientRect()
  const label = name.getBoundingClientRect()
  const dy = revealOffset(rect.top, rect.bottom, top, top + viewport.clientHeight)
  // The sticky end (or change badge) fades the 16px before it in file-tree.css.
  const edge = end.getBoundingClientRect()
  const right = left + viewport.clientWidth

  const dx = viewport.matches(":dir(rtl)")
    ? revealOffset(label.left, label.right, Math.max(left, edge.right + 16), right)
    : revealOffset(label.left, label.right, left, Math.min(right, edge.left - 16))

  if (!dx && !dy) return true
  viewport.scrollBy({ top: dy, left: dx, behavior: "instant" })

  return false
}

// For names wider than the pane, reveal the suffix so similar files can be distinguished.
function revealOffset(start: number, end: number, low: number, high: number) {
  const before = start - low
  const after = end - high

  if (after > 1) return after

  if (before < -1 && after < -1) return Math.max(before, after)

  return 0
}

// Drives the highlight/selection of the flat search-result list from the filter
// input's keyboard events.
export function applyFileListKeyDown(
  event: KeyboardEvent,
  files: readonly string[],
  highlighted: string | undefined,
  options: { onHighlight: (path: string) => void; onSelect: (path: string) => void },
) {
  if (files.length === 0) return

  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    const currentIndex = highlighted ? files.indexOf(highlighted) : -1
    const delta = event.key === "ArrowDown" ? 1 : -1
    const start = currentIndex === -1 ? (delta > 0 ? 0 : files.length - 1) : currentIndex + delta
    const index = Math.max(0, Math.min(files.length - 1, start))
    options.onHighlight(files[index]!)
    event.preventDefault()

    return
  }

  if (event.key !== "Enter") return
  const target = highlighted ?? files[0]

  if (!target) return
  options.onSelect(target)
  event.preventDefault()
}

// Flat list for filtered search results: reuses data-component and row data-slots
// so file-tree.css styles its rows and sticky change badges.
export default function SessionFileList(props: {
  session: MountedSession
  screen: SessionScreen
  files: readonly string[]
  mobile?: boolean
  active?: string
  highlighted?: string
  kinds?: ReadonlyMap<string, ChangeKind>
  id?: string
  role?: "listbox"
  optionID?: (path: string) => string
  onFileClick: (path: string) => void
  onFileDoubleClick?: (path: string) => void
}) {
  const openIn = useOpenInApp({
    get session() {
      return props.session
    },
    path: () => props.screen.file.root,
  })

  const active = () => normalizeFileTreeV2Path(props.active ?? "")
  const highlighted = () => normalizeFileTreeV2Path(props.highlighted ?? "")
  const normalized = createMemo(() => props.files.map(normalizeFileTreeV2Path))
  const folders = createMemo(() => (props.mobile ? distinguishingFolders(normalized()) : undefined))
  const [root, setRoot] = createSignal<HTMLDivElement>()
  const [focused, setFocused] = createSignal<string>()
  const iconResolver = createFileTreeIconResolver("complete")
  const spriteSheet = getBuiltInSpriteSheet("complete") ?? ""

  const virtualizer = createVirtualizer<HTMLDivElement, HTMLDivElement>({
    get count() {
      return props.files.length
    },
    getScrollElement: () => virtualScrollElement(root()),
    initialRect: { width: 0, height: 600 },
    estimateSize: () => (props.mobile ? 44 : FILE_TREE_ROW_HEIGHT),
    gap: 2,
    overscan: 10,
    get getItemKey() {
      const files = props.files

      return (index: number) => files[index] ?? index
    },
    // The filter's aria-activedescendant must still point to a real row after a manual scroll.
    get rangeExtractor(): typeof defaultRangeExtractor {
      const choice = normalized().indexOf(highlighted())
      const focus = focused()
      const pinned = focus ? props.files.indexOf(focus) : -1

      return (range) => {
        const indexes = defaultRangeExtractor(range)

        const count = indexes.length

        if (choice >= 0 && !indexes.includes(choice)) indexes.push(choice)

        if (pinned >= 0 && !indexes.includes(pinned)) indexes.push(pinned)

        return indexes.length === count ? indexes : indexes.sort((a, b) => a - b)
      }
    },
  })

  // The virtual range includes partially clipped rows. Check the pinned option itself
  // when the choice changes, leaving manual scrolling alone between searches.
  createKeyed(
    () => {
      const index = normalized().indexOf(highlighted())

      return index < 0 ? undefined : index
    },
    (index) =>
      queueMicrotask(() => {
        const path = props.files[index]

        if (!path || highlighted() !== normalizeFileTreeV2Path(path)) return
        const id = props.optionID?.(path)

        if (index === 0) {
          const viewport = virtualScrollElement(root())

          if (viewport) viewport.scrollTop = 0
        }

        if (id) ensureFileOptionVisible(id)
      }),
  )

  const virtualItemByKey = createMemo(
    () => new Map(virtualizer.getVirtualItems().map((item) => [item.key, item] as const)),
  )

  const virtualRowKeys = createMemo(() => virtualizer.getVirtualItems().map((item) => item.key))

  const resolveContextPath = (event: MouseEvent) => {
    for (const target of event.composedPath()) {
      if (target instanceof HTMLElement && target.dataset.slot === "file-tree-v2-row" && target.dataset.path) {
        return resolveOpenInAppPath(props.screen.file.root, target.dataset.path)
      }
    }
  }

  return (
    <OpenInAppContextMenuV2 state={openIn} resolvePath={resolveContextPath}>
      <div
        ref={setRoot}
        id={props.id}
        role={props.role}
        data-component="file-tree-v2"
        data-total-rows={props.files.length}
        style={{ position: "relative", height: `${virtualizer.getTotalSize()}px` }}
      >
        <div aria-hidden="true" class="hidden" innerHTML={spriteSheet} />
        <For each={virtualRowKeys()}>
          {(key) => {
            const path = String(key)
            const value = normalizeFileTreeV2Path(path)
            const icon = () => iconResolver.resolveIcon("file-tree-icon-file", value)
            const selected = () => (highlighted() ? highlighted() === value : active() === value)
            const highlightedRow = () => highlighted() === value
            const kind = () => props.kinds?.get(value)
            const directory = () => (value.includes("/") ? getDirectory(value) : undefined)
            const filename = () => getFilename(value)
            const folder = () => folders()?.get(value) ?? getFilename(directory())

            return (
              <Show when={virtualItemByKey().get(key)}>
                {(item) => (
                  <div
                    ref={(row) => {
                      if (!props.mobile) return

                      onMount(() => virtualizer.measureElement(row))
                      onCleanup(() => queueMicrotask(() => virtualizer.measureElement(null)))
                    }}
                    data-index={item().index}
                    style={{
                      position: "absolute",
                      top: "0",
                      "inset-inline-start": "0",
                      width: "100%",
                      "min-width": props.mobile ? undefined : "max-content",
                      height: props.mobile ? undefined : `${item().size}px`,
                      transform: `translateY(${item().start}px)`,
                    }}
                  >
                    <button
                      type="button"
                      id={props.optionID?.(path)}
                      role={props.role ? "option" : undefined}
                      aria-selected={props.role ? selected() : undefined}
                      aria-label={props.mobile ? path : undefined}
                      data-slot="file-tree-v2-row"
                      data-path={path}
                      data-selected={selected() ? "" : undefined}
                      data-highlighted={highlightedRow() ? "" : undefined}
                      style="padding-inline-start: 8px"
                      onFocus={() => setFocused(path)}
                      onBlur={() => setFocused(undefined)}
                      onClick={() => props.onFileClick(path)}
                      onDblClick={() => props.onFileDoubleClick?.(path)}
                    >
                      <svg
                        aria-hidden="true"
                        viewBox="0 0 16 16"
                        width="16"
                        height="16"
                        data-icon-name={icon().remappedFrom ?? icon().name}
                        data-icon-token={icon().token}
                        class="size-4 shrink-0"
                      >
                        <use href={`#${icon().name}`} />
                      </svg>
                      <span data-slot="file-tree-v2-label" class="flex flex-1 shrink-0 items-center whitespace-nowrap">
                        <Show
                          when={props.mobile}
                          fallback={
                            <bdi dir="ltr" class="flex shrink-0">
                              <Show when={directory()}>
                                {(value) => <span class="text-12-medium text-text-muted shrink-0">{value()}</span>}
                              </Show>
                              <span data-slot="file-tree-v2-filename" class="text-12-medium text-text-base shrink-0">
                                {filename()}
                              </span>
                            </bdi>
                          }
                        >
                          <bdi dir="ltr" data-slot="file-tree-v2-filename" class="text-13-medium text-text-base">
                            {filename()}
                          </bdi>
                          <Show when={folder()}>
                            {(label) => (
                              <bdi dir="ltr" class="text-12-regular text-text-weak">
                                {label()}
                              </bdi>
                            )}
                          </Show>
                        </Show>
                      </span>
                      <Show when={kind()} fallback={<span data-slot="file-tree-v2-end" />}>
                        {(value) => (
                          <span data-slot="file-tree-v2-change" data-change={kindChange(value())}>
                            {kindLabel(value())}
                          </span>
                        )}
                      </Show>
                    </button>
                  </div>
                )}
              </Show>
            )
          }}
        </For>
      </div>
    </OpenInAppContextMenuV2>
  )
}
