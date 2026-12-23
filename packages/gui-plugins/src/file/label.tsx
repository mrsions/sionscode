import { createMemo, Show, type JSX } from "solid-js"
import { FileIcon } from "@opencode/ui/file-icon"
import { getFilename } from "@opencode/util/path"

// Give the number and extension priority when a tab or the preview runs
// out of room. Split at a grapheme boundary so emoji stay intact.
export function FileName(props: { name: string; slot?: string }) {
  const split = createMemo(() => {
    const name = props.name

    // Keep an RTL stem in a single run. Splitting a date after it can make
    // the two halves of 2026 appear on opposite sides of the filename.
    if (/[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(name)) {
      return name.search(/[-_. 0-9]*(?:\.[a-zA-Z0-9]+)?$/)
    }

    if (name.length <= 8) return 0

    const parts =
      "Segmenter" in Intl
        ? Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(name), (part) => part.segment)
        : Array.from(name)

    return parts.slice(0, -8).join("").length
  })

  return (
    <bdi dir="ltr" data-slot={props.slot} aria-label={props.name} class="flex min-w-0 overflow-hidden whitespace-nowrap">
      <span class="shrink-[9999] truncate">{props.name.slice(0, split())}</span>
      <span class="truncate">{props.name.slice(split())}</span>
    </bdi>
  )
}

export function FileLabel(props: { path: string; folder?: string; mobile?: boolean }) {
  return (
    <span
      dir="ltr"
      class="flex min-w-0 items-baseline"
      classList={{ "flex-wrap gap-x-1 leading-[var(--line-height-compact)]": props.mobile && !!props.folder }}
      title={props.folder ? props.path : undefined}
    >
      <FileName name={getFilename(props.path)} />
      <Show when={props.folder}>
        {(folder) => (
          <span class="min-w-0 text-v2-text-text-muted" classList={{ "ms-1 max-w-[60%] shrink-0": !props.mobile }}>
            <FileName name={"· " + folder()} />
          </span>
        )}
      </Show>
    </span>
  )
}

/** A file tab's trigger content. The selected tab's icon colour comes from the tab CSS. */
export function FileVisual(props: { path: string; folder?: string; temporary?: boolean; notFound?: boolean }): JSX.Element {
  return (
    <div class="flex items-center min-w-0">
      <span data-slot="file-tab-icon" class="relative inline-flex h-4 w-6">
        <FileIcon node={{ path: props.path, type: "file" }} class="absolute inset-0 size-4 tab-fileicon-color" />
        <FileIcon node={{ path: props.path, type: "file" }} mono class="absolute inset-0 size-4 tab-fileicon-mono" />
      </span>
      <span
        class="min-w-[min(100%,57px)] shrink-[9999] font-sans font-medium leading-[calc(var(--font-size-base)*1.5)] tracking-normal truncate"
        classList={{ italic: props.temporary, "line-through": props.notFound }}
        data-file-not-found={props.notFound ? "" : undefined}
      >
        <FileLabel path={props.path} folder={props.folder} />
      </span>
    </div>
  )
}
