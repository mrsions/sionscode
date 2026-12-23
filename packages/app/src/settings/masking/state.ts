import { uuid } from "@opencode/util/uuid"
import { createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { useServerSDK } from "@/runtime/server/client"
import { formatServerError } from "@/runtime/server/errors"
import { transition, view, type State, type Event, type Rule } from "./machine"

export function useMasking() {
  const api = useServerSDK().api.experimental.masking
  const [state, setState] = createSignal<State>({ status: "empty" })
  const dispatch = (event: Event) => setState((current) => transition(current, event))
  const data = createMemo(() => view(state()))
  const lifetime = new AbortController()
  onCleanup(() => {
    dispatch({ type: "dispose" })
    lifetime.abort()
  })

  // Write-only patterns and the sample stay out of query caches and browser storage.
  async function run(job: "load" | "preview" | "save") {
    const id = uuid()
    const claim = dispatch({ type: "start", job, id })

    if (claim.status !== "busy" || claim.id !== id) return
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)])

    try {
      const draft = claim.draft

      if (job === "load" || !draft) {
        const result = await api.settings({}, { signal })
        dispatch({ type: "settings", id, value: result.data })
      } else if (job === "save") {
        const result = await api.configure({ revision: draft.revision, rules: draft.rules }, { signal })
        dispatch({ type: "settings", id, value: result.data })
      } else {
        const result = await api.preview(
          { revision: draft.revision, rules: draft.rules, sample: draft.sample },
          { signal },
        )

        dispatch({ type: "preview", id, masked: result.data.masked })
      }
    } catch (error) {
      const code = formatServerError(error)
      dispatch({
        type: "failure",
        id,
        code: ["pattern", "rule", "capture", "collision", "limit", "conflict"].includes(code) ? code : "request",
      })
    }
  }

  onMount(() => void run("load"))
  const rules = (value: readonly Rule[]) => dispatch({ type: "rules", value })

  return {
    data,
    run,
    sample: (value: string) => dispatch({ type: "sample", value }),
    add: (name: string) => {
      const id = uuid()
      rules([
        ...data().rules,
        { id, name, mode: "literal", enabled: true, ignoreCase: false, replacement: "", pattern: "" },
      ])

      return id
    },
    change: (id: string, patch: Partial<Rule>) =>
      rules(data().rules.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule))),
    remove: (id: string) => rules(data().rules.filter((rule) => rule.id !== id)),
    move: (index: number, offset: number) => {
      const list = [...data().rules]
      const [rule] = list.splice(index, 1)
      list.splice(index + offset, 0, rule)
      rules(list)
    },
  }
}
