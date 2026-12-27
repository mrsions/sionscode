import { uuid } from "@opencode/util/uuid"
import { createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { useServerSDK } from "@/runtime/server/client"
import { formatServerError } from "@/runtime/server/errors"
import { transition, view, type State, type Event, type Edit } from "./machine"

export function useNsfw() {
  const api = useServerSDK().api.experimental.masking
  const [state, setState] = createSignal<State>({ status: "empty" })
  const dispatch = (event: Event) => setState((current) => transition(current, event))
  const data = createMemo(() => view(state()))
  const lifetime = new AbortController()
  onCleanup(() => {
    dispatch({ type: "dispose" })
    lifetime.abort()
  })

  async function run(job: "load" | "save") {
    const id = uuid()
    const claim = dispatch({ type: "start", id, job })

    if (claim.status !== "busy" || claim.id !== id) return

    try {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)])

      const result =
        job === "save" && claim.draft
          ? await api.configureFilter(claim.draft.value, { signal })
          : await api.filter({}, { signal })

      dispatch({ type: "success", id, value: result.data })
    } catch (error) {
      dispatch({ type: "failure", id, code: formatServerError(error) === "conflict" ? "conflict" : "request" })
    }
  }

  onMount(() => void run("load"))

  return { data, run, edit: (patch: Edit) => dispatch({ type: "edit", patch }) }
}
