import { uuid } from "@opencode/util/uuid"
import { createMemo, createSignal, onCleanup } from "solid-js"
import { candidates, maxBytes, sources } from "./corpus"
import { initial, transition, view, type State } from "./review-machine"

export function useReview() {
  const [state, setState] = createSignal<State>(initial)
  const dispatch = (event: Parameters<typeof transition>[1]) => setState((s) => transition(s, event))
  const lifetime = new AbortController()

  onCleanup(() => {
    dispatch({ type: "dispose" })
    lifetime.abort()
  })

  async function load(input: { source: keyof typeof sources } | { source: "file"; file: File }) {
    const id = uuid()
    const { source } = input
    const claim = dispatch({ type: "load", source, id })

    if (claim.status !== "loading" || claim.id !== id) return

    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)])
    const timeout = () => dispatch({ type: "failure", id, error: "timeout" })
    signal.addEventListener("abort", timeout, { once: true })

    try {
      const file = input.source === "file" ? input.file : await download(input.source, signal)

      if (file.size > maxBytes) return dispatch({ type: "failure", id, error: "size" })
      const text = await file.text()
      signal.throwIfAborted()
      const rows = await candidates(text)

      dispatch({ type: "success", id, rows })
    } catch {
      dispatch({ type: "failure", id, error: source === "file" ? "format" : "network" })
    } finally {
      signal.removeEventListener("abort", timeout)
    }
  }

  return { data: createMemo(() => view(state())), dispatch, load }
}

async function download(source: keyof typeof sources, signal: AbortSignal) {
  const response = await fetch(sources[source], { signal, credentials: "omit", referrerPolicy: "no-referrer" })

  if (!response.ok) throw new Error()

  return response.blob()
}
