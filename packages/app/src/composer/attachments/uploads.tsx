import { batch, createEffect, createMemo, createRoot, createSignal, For, on, onCleanup, Show, untrack } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import { Icon } from "@opencode/ui/icon"
import { Toast, toaster, showToast } from "@opencode/ui/toast"
import { abort } from "@opencode/util/abort"
import { useLanguage } from "@/runtime/i18n/language"
import {
  INITIAL_UPLOAD_MACHINE_STATE,
  isWaiting,
  selectUploadEntries,
  transitionUploads,
  uploadPercent,
  type UploadEntry,
  type UploadScope,
  type UploadMachineEffect,
  type UploadMachineEvent,
  type UploadMachineState,
} from "./upload-machine"

export type Upload = {
  id: string
  filename: string
  mime: string
  size: number
  loaded: number
  waiting: boolean
  cancel: () => void
}

type UploadWork = (report: (loaded: number) => void, signal: AbortSignal) => Promise<string>

// Uploads outlive the composer that started them, so one process-wide machine feeds every chip
// and the single progress toast.
const [machineState, setMachineState] = createSignal(INITIAL_UPLOAD_MACHINE_STATE)

// Rows keep their identity while progress streams, so a cancel button under the pointer is not replaced.
const [view, setView] = createStore<{ items: Upload[] }>({ items: [] })

// A second toast would cover every cancel button. Keep failures with the
// progress list until dismissed or the remaining uploads settle.
const [failures, setFailures] = createSignal<string[]>([])

export function reportUploadFailure(filename: string, reason: string) {
  setFailures((items) => [...items, `${filename} · ${reason}`])
}

type Run = {
  work: UploadWork
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the composer formats the underlying upload error
  onError?: (error: unknown, filename: string) => void
  result: PromiseWithResolvers<string | undefined>
  controller: AbortController
  timer?: ReturnType<typeof setTimeout>
}

const runs = new Map<number, Run>()

// Handed from `track` to the `upload.run` effect its start causes in the same dispatch.
let starting: Pick<Run, "work" | "result" | "onError"> | undefined

function dispatch(event: UploadMachineEvent) {
  const previous = untrack(machineState)
  const next = transitionUploads(previous, event)

  // Publish the last failure together with the empty list so earlier failures
  // and the final one produce a single summary.
  batch(() => {
    if (next.state !== previous) {
      setMachineState(next.state)
      setView("items", reconcile(selectUploadEntries(next.state).map(row), { key: "id" }))
    }

    next.effects.forEach((effect) => run(effect, previous))
  })
}

function uploadLabel(entry: UploadEntry) {
  return entry.order ? `${entry.order.position}/${entry.order.total} · ${entry.filename}` : entry.filename
}

function row(entry: UploadEntry): Upload {
  return {
    id: entry.id,
    filename: uploadLabel(entry),
    waiting: isWaiting(entry),
    mime: entry.mime,
    size: entry.size,
    loaded: entry.loaded,
    cancel: () => dispatch({ type: "upload.cancelled", id: entry.id }),
  }
}

function run(effect: UploadMachineEffect, previous: UploadMachineState) {
  const attempt = effect.attempt

  if (effect.type === "upload.run") {
    if (!starting) return
    const current: Run = { ...starting, controller: new AbortController() }
    starting = undefined
    runs.set(attempt, current)
    void Promise.try(() =>
      current.work((loaded) => dispatch({ type: "upload.progress", attempt, loaded }), current.controller.signal),
    ).then(
      (path) => dispatch({ type: "upload.succeeded", attempt, path }),
      (error) => dispatch({ type: "upload.failed", attempt, error }),
    )

    return
  }

  const current = runs.get(attempt)

  if (!current) return
  clearTimeout(current.timer)

  if (effect.type === "timer.clear") return

  if (effect.type === "timer.reset") {
    current.timer = setTimeout(() => dispatch({ type: "upload.timed-out", attempt }), effect.timeoutMs)

    return
  }

  if (effect.type === "upload.abort") return abort(current.controller)
  runs.delete(attempt)

  if (effect.type === "upload.resolve") return current.result.resolve(effect.path)
  const entry = selectUploadEntries(previous).find((item) => item.attempt === attempt)

  if (!current.onError || !entry) return current.result.reject(effect.error)
  current.result.resolve(undefined)
  current.onError(effect.error, uploadLabel(entry))
}

export const uploads = {
  items: () => view.items,
  /** Uploads in flight for one draft; they survive the composer view remounting. */
  forScope(scope: UploadScope) {
    const ids = selectUploadEntries(machineState()).flatMap((entry) => (entry.scope === scope ? [entry.id] : []))

    return view.items.filter((item) => ids.includes(item.id))
  },
  /** Resolves with the path, or undefined on cancellation or a handled failure. */
  track(
    input: Pick<UploadEntry, "id" | "scope" | "filename" | "mime" | "size">,
    work: UploadWork,
    onError?: Run["onError"],
  ) {
    const result = Promise.withResolvers<string | undefined>()
    starting = { work, result, onError }
    dispatch({ type: "upload.started", ...input })

    // A duplicate id starts nothing.
    if (starting) {
      starting = undefined
      result.resolve(undefined)
    }

    return result.promise
  },
  cancel: (id: string) => dispatch({ type: "upload.cancelled", id }),
  cancelScope: (scope: UploadScope) => dispatch({ type: "scope.cancelled", scope }),
}

// Sonner builds toast content outside the app's Solid tree: no context and no owner. This host
// lives inside the providers, lends the toast its language instance, and gives the content a
// root of its own so progress stays reactive.
export function UploadToastHost() {
  const language = useLanguage()
  let toast: { id: number; dispose: () => void } | undefined

  createEffect(() => {
    if (view.items.length || !failures().length) return

    showToast({
      className: "upload-summary",
      variant: "error",
      title: language.t("prompt.toast.uploadFailed.title"),
      description: failures().join("; "),
    })
    setFailures([])
  })

  const dismiss = () => {
    if (!toast) return
    toaster.dismiss(toast.id)
    toast.dispose()
    toast = undefined
  }

  createEffect(
    on(
      () => view.items.length > 0,
      (uploading) => {
        if (!uploading) return dismiss()

        if (toast) return
        let root: (() => void) | undefined

        const id = toaster.show(
          (props) => {
            // Sonner renders the content again when the toast resizes; the previous root must not leak.
            root?.()

            return createRoot((dispose) => {
              root = dispose

              return <UploadToast toastId={props.toastId} language={language} />
            })
          },
          { persistent: true, resize: () => view.items.length + failures().length },
        )

        toast = {
          id,
          dispose: () => {
            root?.()
            root = undefined
          },
        }
      },
    ),
  )
  onCleanup(dismiss)

  return null
}

function UploadToast(props: { toastId: number; language: ReturnType<typeof useLanguage> }) {
  let list: HTMLDivElement | undefined
  // Freeze membership during a tap, not progress or the underlying uploads.
  const rows = createMemo(() => view.items.slice())
  const [press, setPress] = createSignal<{ items: Upload[]; errors: string[]; item: Upload; button: HTMLButtonElement }>()

  let releaseTimer: ReturnType<typeof setTimeout> | undefined

  function release() {
    clearTimeout(releaseTimer)
    setPress(undefined)
  }

  onCleanup(() => clearTimeout(releaseTimer))

  function endTouch(event: TouchEvent) {
    if (event.currentTarget !== press()?.button) return

    // Only a native click confirms a tap. A touch that brakes momentum also
    // fires touchend, but no click. Keep the hit target stable through the
    // browser's delayed click window; the fallback only unfreezes the list.
    clearTimeout(releaseTimer)
    releaseTimer = setTimeout(release, 350)
  }

  // Shrinking the window can collapse a full list to one row without changing
  // its membership. Don't leave Enter targeting an offscreen cancel button.
  createResizeObserver(
    () => list,
    (_, element) => {
      const focus = document.activeElement

      if (focus && element.contains(focus)) focus.scrollIntoView({ block: "nearest" })
    },
  )

  // Measure before For removes a row. Native scroll anchoring can pick the first
  // visible row instead of the keyboard user's focused cancel button.
  const display = createMemo(() => {
    const items = press()?.items ?? rows()
    const errors = press()?.errors ?? failures()
    const focus = document.activeElement

    if (!list || !focus || !list.contains(focus)) return { items, errors }

    const bounds = list.getBoundingClientRect()
    const button = focus.getBoundingClientRect()

    if (button.bottom <= bounds.top || button.top >= bounds.bottom) return { items, errors }

    return { items, errors, focus, top: button.top }
  })

  createEffect(() => {
    const { focus, top } = display()

    if (!focus || !list?.contains(focus)) return

    // The error panel can shrink the list even at scrollTop zero. Keep the
    // button as close to its old position as the new visible area allows.
    const bounds = list.getBoundingClientRect()
    const button = focus.getBoundingClientRect()
    const target = Math.max(bounds.top, Math.min(top, bounds.bottom - button.height))
    list.scrollTop += button.top - target
  })

  return (
    <Toast toastId={props.toastId}>
      <Show when={display().errors.length}>
        <div data-component="upload-errors" role="alert" onPointerDown={(event) => event.stopPropagation()}>
          <div
            data-slot="upload-error-details"
            data-scrollable
            onKeyDown={(event) => {
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return

              if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return

              const details = event.currentTarget

              if (details.scrollHeight <= details.clientHeight) return

              // A native arrow step can skip a whole line in a compact toast.
              // Realign to a line boundary after a partial wheel or touch scroll.
              const line = Number.parseFloat(getComputedStyle(details).lineHeight)

              // Zoom can round a requested boundary by a fraction of a CSS pixel.
              const next =
                event.key === "ArrowDown"
                  ? Math.floor((details.scrollTop + 1) / line) + 1
                  : Math.ceil((details.scrollTop - 1) / line) - 1

              event.preventDefault()
              details.scrollTop = next * line
            }}
          >
            <strong>{props.language.t("prompt.toast.uploadFailed.title")}</strong>
            <For each={display().errors}>{(error) => <div dir="auto">{error}</div>}</For>
          </div>
          <button
            type="button"
            aria-label={props.language.t("prompt.toast.uploadFailed.dismiss")}
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              // Move before the dismiss button disappears: an immediate Tab
              // must start at the first upload, not at the document body.
              if (document.activeElement === event.currentTarget) list?.querySelector("button")?.focus()

              setFailures([])
            }}
          >
            <Icon name="close" />
          </button>
        </div>
      </Show>
      <Toast.Content
        ref={list}
        data-component="upload-list"
        data-scrollable
        onPointerDown={(event) => {
          // Sonner captures the pointer for swipe-to-dismiss. Leave scrolling to the list.
          const content = event.currentTarget

          if (content.scrollHeight > content.clientHeight) event.stopPropagation()
        }}
      >
        <For each={display().items}>
          {(item) => (
            <div data-component="upload-row">
              <div data-slot="upload-row-label">
                <span data-slot="upload-row-name" title={item.filename}>
                  {item.filename}
                </span>
                <span data-slot="upload-row-percent">
                  {item.waiting
                    ? props.language.t("ui.promptInput.uploadWaiting")
                    : props.language.t("prompt.toast.uploading.percent", { percent: uploadPercent(item) })}
                </span>
              </div>
              <div data-slot="upload-row-track">
                <div
                  data-component="upload-progress"
                  role="progressbar"
                  aria-label={item.filename}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={uploadPercent(item)}
                >
                  <div data-slot="upload-progress-bar" style={{ width: `${uploadPercent(item)}%` }} />
                </div>
                <button
                  type="button"
                  data-slot="upload-row-cancel"
                  aria-label={props.language.t("prompt.toast.uploading.cancelFile", { filename: item.filename })}
                  onPointerDown={(event) => {
                    if (event.pointerType === "touch" && event.isPrimary) {
                      clearTimeout(releaseTimer)
                      // A quick second tap can arrive before the previous touch's
                      // fallback. Keep the rows actually under this finger.
                      const { items, errors } = display()
                      setPress({ items, errors, item, button: event.currentTarget })
                    }
                  }}
                  onKeyDown={(event) => {
                    // Holding Enter on dismiss or cancel must not cancel the next file.
                    if (event.key === "Enter" && event.repeat) event.preventDefault()
                  }}
                  onPointerCancel={release}
                  onMouseDown={(event) => event.preventDefault()}
                  on:touchend={endTouch}
                  onClick={(event) => {
                    const start = press()
                    release()

                    if (event.detail && start && start.item !== item) return

                    if (rows().includes(item)) item.cancel()
                  }}
                >
                  <Icon name="close" />
                </button>
              </div>
            </div>
          )}
        </For>
      </Toast.Content>
    </Toast>
  )
}
